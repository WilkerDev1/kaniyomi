#!/usr/bin/env python3
"""Fails if ART would refuse to load a class of an APK because of how it holds a monitor.

ART rejects a whole class (VerifyError at runtime) when one of its methods has an instruction that
can throw, inside a `try` block and with a monitor held, without a catch-all handler: "expected to
be within a catch-all for an instruction where a monitor is held". Neither the compiler, R8 nor the
unit tests on the JVM notice it. Kaniyomi 0.4.0 shipped with such a method.

This repeats that check of ART's method_verifier.cc on the output of `dexdump -d`:

  - `monitor-enter` and `monitor-exit` are followed through branches, switches and handlers.
  - A catch-all is a handler for `<any>` or for java.lang.Throwable.
  - Without any `try` around the instruction there is no violation: ART only runs it slower.
  - `monitor-exit` does not count as an instruction that can throw, and neither does the outermost
    `monitor-enter`, which would throw before taking the lock.

When several paths reach an instruction with different locks held, all of them are checked.

Usage: verify-dex-art-locks.py FILE...

Each FILE is an .apk, a .dex or the saved output of `dexdump -d`. dexdump is looked up in
$ANDROID_HOME/build-tools (the newest version) and then in PATH. Prefer the APK to a saved dump:
dexdump cuts long switch tables short, and only the DEX has the rest.

Exit code: 0 without violations, 1 with violations, 2 if a file could not be checked.
"""

import argparse
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

CATCH_ALL = {"<any>", "Ljava/lang/Throwable;"}
MAX_DEPTH = 32  # ART does not track more nested monitors.

# The opcodes without kThrow in ART's dex_instruction_list.h. Any other one is assumed to throw.
CANNOT_THROW = re.compile(
    r"nop$|move|return|goto|if-|cmp|(packed|sparse)-switch$|monitor-exit$"
    r"|const(/|$|-wide)"
    r"|(neg|not)-|(int|long|float|double)-to-"
    r"|(add|sub|mul|and|or|xor|shl|shr|ushr|rsub)-"
    r"|(div|rem)-(float|double)"
)

INSTRUCTION = re.compile(r"([0-9a-f]+): ([0-9a-f. ]+)\|([0-9a-f]{4,}): (\S+) ?(.*)")
TRY_RANGE = re.compile(r"\s+0x([0-9a-f]+) - 0x([0-9a-f]+)")
HANDLER = re.compile(r"\s+(\S+) -> 0x([0-9a-f]+)")
BRANCH = re.compile(r"([0-9a-f]{4,}) // [+-]")


class CheckError(Exception):
    """The input could not be checked, so nothing can be said about it."""


class Instruction:
    __slots__ = ("offset", "units", "address", "opcode", "operands")

    def __init__(self, match):
        self.offset = int(match[1], 16)  # In bytes, from the start of the DEX.
        self.units = match[2]
        self.address = int(match[3], 16)  # In 16-bit units, from the start of the method.
        self.opcode = match[4]
        self.operands = match[5]


class Method:
    def __init__(self, class_name, name):
        self.class_name = class_name
        self.name = name
        self.signature = ""
        self.instructions = []
        self.tries = []  # (start, end, [(exception type, handler address)])

    def __str__(self):
        return f"{self.class_name}->{self.name}{self.signature}"


def parse_methods(lines):
    """Yields the methods with code in the output of `dexdump -d`."""
    class_name = method = None
    in_catches = False
    for line in lines:
        if match := INSTRUCTION.match(line):
            if method is None:
                raise CheckError(f"instruction outside of a method: {line.strip()}")
            method.instructions.append(Instruction(match))
        elif line.startswith("  Class descriptor"):
            if method and method.instructions:
                yield method
            method, in_catches = None, False
            class_name = line.split("'")[1]
        elif line.startswith("      name          :"):  # Of a field or a method.
            if method and method.instructions:
                yield method
            method, in_catches = Method(class_name, line.split("'")[1]), False
        elif line.startswith("      type          :") and method:
            method.signature = line.split("'")[1]
        elif line.startswith("      catches       :"):
            in_catches = True
        elif line.startswith("      positions     :"):
            in_catches = False
        elif in_catches:
            if match := TRY_RANGE.match(line):
                method.tries.append((int(match[1], 16), int(match[2], 16), []))
            elif match := HANDLER.match(line):
                method.tries[-1][2].append((match[1], int(match[2], 16)))
    if method and method.instructions:
        yield method


def switch_targets(payload, dex):
    """The relative targets of a switch table, or None if the dump cuts it and there is no DEX."""
    if dex is not None:
        data, start = dex, payload.offset
    else:
        data = bytes.fromhex("".join(re.findall(r"\b[0-9a-f]{4}\b", payload.units)))
        start = 0
    ident, size = struct.unpack_from("<HH", data, start)
    if ident not in (0x0100, 0x0200):
        raise CheckError(f"no switch table at {payload.offset:#x}")
    # Packed: the first key and the targets. Sparse: all the keys and the targets.
    targets = start + 4 + 4 * (1 if ident == 0x0100 else size)
    if targets + 4 * size > len(data):
        if dex is not None:
            raise CheckError(f"switch table out of bounds at {payload.offset:#x}")
        return None
    return struct.unpack_from(f"<{size}i", data, targets)


def branch_target(instruction):
    if instruction.opcode == "goto/32":  # The only one that dexdump prints as a relative offset.
        if match := re.match(r"#([0-9a-f]{8})", instruction.operands):
            return instruction.address + struct.unpack(">i", bytes.fromhex(match[1]))[0]
    if match := BRANCH.search(instruction.operands):
        return int(match[1], 16)
    raise CheckError(f"unknown branch: {instruction.opcode} {instruction.operands}")


def check_method(method, dex):
    """Returns the violating instructions, and how many switch tables could not be followed."""
    code = method.instructions
    index = {instruction.address: i for i, instruction in enumerate(code)}
    violations, cut_switches = {}, set()
    seen = {(code[0].address, 0)}
    pending = list(seen)

    def go(address, depth):
        if address not in index:
            raise CheckError(f"{method}: jump to an unknown address {address:#x}")
        if (address, depth) not in seen:
            seen.add((address, depth))
            pending.append((address, depth))

    while pending:
        address, before = pending.pop()
        position = index[address]
        instruction = code[position]
        opcode = instruction.opcode
        after = before
        if opcode == "monitor-enter":
            after = min(before + 1, MAX_DEPTH)
        elif opcode == "monitor-exit":
            after = max(before - 1, 0)

        if not CANNOT_THROW.match(opcode):
            handlers = next((h for start, end, h in method.tries if start <= address < end), [])
            for _, handler in handlers:
                go(handler, before)
            if before > 0 and handlers and not any(kind in CATCH_ALL for kind, _ in handlers):
                violations[address] = (instruction, handlers)

        if opcode.startswith("return") or opcode == "throw":
            continue
        if opcode.startswith("goto"):
            go(branch_target(instruction), after)
            continue
        if opcode.startswith("if-"):
            go(branch_target(instruction), after)
        elif opcode in ("packed-switch", "sparse-switch"):
            table = branch_target(instruction)
            if table not in index:
                raise CheckError(f"{method}: no switch table at {table:#x}")
            targets = switch_targets(code[index[table]], dex)
            if targets is None:
                cut_switches.add(address)
            for target in targets or ():
                go(address + target, after)
        if position + 1 < len(code):
            go(code[position + 1].address, after)

    return [violations[address] for address in sorted(violations)], len(cut_switches)


def find_dexdump():
    for variable in ("ANDROID_HOME", "ANDROID_SDK_ROOT"):
        if sdk := os.environ.get(variable):
            found = [path for path in Path(sdk).glob("build-tools/*/dexdump*") if path.stem == "dexdump"]
            if found:
                return str(max(found, key=lambda path: [int(n) for n in re.findall(r"\d+", path.parent.name)]))
    if found := shutil.which("dexdump"):
        return found
    raise CheckError("dexdump not found: set ANDROID_HOME to an SDK with build-tools, or add it to PATH")


class Report:
    def __init__(self):
        self.methods = self.with_monitors = self.violations = self.cut_switches = 0

    def check(self, label, lines, dex=None):
        methods = 0
        for method in parse_methods(lines):
            methods += 1
            if not any(instruction.opcode == "monitor-enter" for instruction in method.instructions):
                continue
            self.with_monitors += 1
            violations, cut_switches = check_method(method, dex)
            self.cut_switches += cut_switches
            self.violations += len(violations)
            if violations:
                print(f"VIOLATION {label}: {method}")
            for instruction, handlers in violations:
                caught = ", ".join(kind for kind, _ in handlers)
                print(f"  {instruction.address:#06x}: {instruction.opcode} {instruction.operands}")
                print(f"          only catches {caught}")
        self.methods += methods
        return methods


def check_dex(report, dexdump, label, path):
    with tempfile.TemporaryFile("w+", encoding="utf-8", errors="replace") as errors:
        with subprocess.Popen(
            [dexdump, "-d", str(path)], stdout=subprocess.PIPE, stderr=errors, encoding="utf-8", errors="replace"
        ) as process:
            methods = report.check(label, process.stdout, path.read_bytes())
        if process.returncode:
            errors.seek(0)
            raise CheckError(f"{label}: dexdump failed ({process.returncode}): {errors.read().strip()}")
    return methods


def check_file(report, path):
    with open(path, "rb") as file:
        magic = file.read(4)
    if magic == b"dex\n":
        methods = check_dex(report, find_dexdump(), path.name, path)
    elif zipfile.is_zipfile(path):
        methods = 0
        with zipfile.ZipFile(path) as apk, tempfile.TemporaryDirectory() as directory:
            names = [name for name in apk.namelist() if re.fullmatch(r"classes\d*\.dex", name)]
            for name in names:
                dex = Path(apk.extract(name, directory))
                methods += check_dex(report, find_dexdump(), f"{path.name}/{name}", dex)
    else:
        with open(path, encoding="utf-8", errors="replace") as lines:
            methods = report.check(path.name, lines)
    # An empty result must not look like a good one.
    if not methods:
        raise CheckError(f"{path}: no methods with code found")


def main():
    parser = argparse.ArgumentParser(description="Checks the monitors of an APK like ART's verifier does.")
    parser.add_argument("files", nargs="+", type=Path, metavar="FILE", help=".apk, .dex or output of `dexdump -d`")
    report = Report()
    try:
        for path in parser.parse_args().files:
            check_file(report, path)
    except (CheckError, OSError, zipfile.BadZipFile, struct.error) as error:
        print(f"error: {error}", file=sys.stderr)
        return 2
    if report.cut_switches:
        print(f"warning: {report.cut_switches} switch tables are cut in the dump; check the APK instead", file=sys.stderr)
    print(
        f"{report.methods} methods checked, {report.with_monitors} with monitors: "
        f"{report.violations} instructions that ART rejects"
    )
    return 1 if report.violations else 0


if __name__ == "__main__":
    sys.exit(main())
