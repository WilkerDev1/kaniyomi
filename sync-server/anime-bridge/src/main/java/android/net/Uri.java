package android.net;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Immutable and, like Android's, lenient: any string can be parsed. */
public final class Uri implements Comparable<Uri> {
    /** RFC 3986, appendix B. */
    private static final Pattern PARTS =
        Pattern.compile("^(?:([^:/?#]+):)?(?://([^/?#]*))?([^?#]*)(?:\\?([^#]*))?(?:#(.*))?$", Pattern.DOTALL);
    private static final String UNRESERVED = "_-!.~'()*";

    public static final Uri EMPTY = new Uri(""); // After PARTS, which it needs.

    private final String text;
    private final String scheme;
    private final String authority;
    private final String path;
    private final String query;
    private final String fragment;

    private Uri(String text) {
        this.text = text;
        Matcher m = PARTS.matcher(text);
        if (!m.matches()) throw new IllegalArgumentException("Invalid uri: " + text);
        scheme = m.group(1);
        authority = m.group(2);
        path = m.group(3);
        query = m.group(4);
        fragment = m.group(5);
    }

    public static Uri parse(String uriString) {
        return new Uri(uriString);
    }

    public Builder buildUpon() {
        return new Builder(this);
    }

    public static Uri fromFile(File file) {
        return new Uri("file://" + encode(file.getAbsolutePath(), "/"));
    }

    public static String encode(String s) {
        return encode(s, null);
    }

    public static String encode(String s, String allow) {
        if (s == null) return null;
        StringBuilder out = new StringBuilder(s.length() + 16);
        for (int i = 0; i < s.length(); ) {
            int c = s.codePointAt(i);
            i += Character.charCount(c);
            boolean plain = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
                || UNRESERVED.indexOf(c) >= 0 || (allow != null && allow.indexOf(c) >= 0);
            if (plain) {
                out.appendCodePoint(c);
            } else {
                for (byte b : new String(Character.toChars(c)).getBytes(StandardCharsets.UTF_8)) {
                    out.append('%').append(String.format("%02X", b & 0xff));
                }
            }
        }
        return out.toString();
    }

    /** Unlike {@link java.net.URLDecoder}, keeps "+" and does not throw on malformed escapes. */
    public static String decode(String s) {
        if (s == null || s.indexOf('%') < 0) return s;
        byte[] in = s.getBytes(StandardCharsets.UTF_8);
        ByteArrayOutputStream out = new ByteArrayOutputStream(in.length);
        for (int i = 0; i < in.length; i++) {
            int hi = i + 2 < in.length && in[i] == '%' ? Character.digit(in[i + 1], 16) : -1;
            int lo = hi >= 0 ? Character.digit(in[i + 2], 16) : -1;
            if (lo >= 0) {
                out.write(hi << 4 | lo);
                i += 2;
            } else {
                out.write(in[i]);
            }
        }
        return out.toString(StandardCharsets.UTF_8);
    }

    public String getScheme() {
        return scheme;
    }

    public String getAuthority() {
        return decode(authority);
    }

    public String getEncodedAuthority() {
        return authority;
    }

    public String getHost() {
        if (authority == null) return null;
        String host = authority.substring(authority.lastIndexOf('@') + 1);
        int port = portSeparator(host);
        return decode(port < 0 ? host : host.substring(0, port));
    }

    public int getPort() {
        if (authority == null) return -1;
        int port = portSeparator(authority);
        try {
            return port < 0 ? -1 : Integer.parseInt(authority.substring(port + 1));
        } catch (NumberFormatException e) {
            return -1;
        }
    }

    private static int portSeparator(String authority) {
        int colon = authority.lastIndexOf(':');
        return colon > authority.lastIndexOf(']') && colon > authority.lastIndexOf('@') ? colon : -1;
    }

    public String getPath() {
        return decode(path);
    }

    public String getEncodedPath() {
        return path;
    }

    public List<String> getPathSegments() {
        List<String> segments = new ArrayList<>();
        for (String s : path.split("/")) if (!s.isEmpty()) segments.add(decode(s));
        return Collections.unmodifiableList(segments);
    }

    public String getLastPathSegment() {
        List<String> segments = getPathSegments();
        return segments.isEmpty() ? null : segments.get(segments.size() - 1);
    }

    public String getQuery() {
        return decode(query);
    }

    public String getEncodedQuery() {
        return query;
    }

    public String getFragment() {
        return decode(fragment);
    }

    public String getEncodedFragment() {
        return fragment;
    }

    public Set<String> getQueryParameterNames() {
        Set<String> names = new LinkedHashSet<>();
        for (String[] p : queryParameters()) names.add(p[0]);
        return Collections.unmodifiableSet(names);
    }

    public List<String> getQueryParameters(String key) {
        List<String> values = new ArrayList<>();
        for (String[] p : queryParameters()) if (p[0].equals(key)) values.add(p[1]);
        return Collections.unmodifiableList(values);
    }

    public String getQueryParameter(String key) {
        List<String> values = getQueryParameters(key);
        return values.isEmpty() ? null : values.get(0);
    }

    private List<String[]> queryParameters() {
        List<String[]> parameters = new ArrayList<>();
        if (query == null) return parameters;
        for (String pair : query.split("&")) {
            if (pair.isEmpty()) continue;
            int eq = pair.indexOf('=');
            String name = eq < 0 ? pair : pair.substring(0, eq);
            String value = eq < 0 ? "" : pair.substring(eq + 1);
            parameters.add(new String[] {decode(name), decode(value.replace('+', ' '))});
        }
        return parameters;
    }

    @Override
    public int compareTo(Uri other) {
        return text.compareTo(other.text);
    }

    @Override
    public boolean equals(Object other) {
        return other instanceof Uri && text.equals(((Uri) other).text);
    }

    @Override
    public int hashCode() {
        return text.hashCode();
    }

    @Override
    public String toString() {
        return text;
    }

    /** Enough of Android's builder for extensions that add or replace query parameters. */
    public static final class Builder {
        private String scheme;
        private String authority;
        private String path;
        private String fragment;
        private final List<String[]> query = new ArrayList<>();

        private Builder(Uri uri) {
            scheme = uri.scheme;
            authority = uri.authority;
            path = uri.path;
            fragment = uri.fragment;
            query.addAll(uri.queryParameters());
        }

        public Builder scheme(String scheme) {
            this.scheme = scheme;
            return this;
        }

        public Builder encodedAuthority(String authority) {
            this.authority = authority;
            return this;
        }

        public Builder authority(String authority) {
            this.authority = authority == null ? null : encode(authority, ":@[]");
            return this;
        }

        public Builder path(String path) {
            this.path = path == null ? null : encode(path, "/");
            return this;
        }

        public Builder encodedPath(String path) {
            this.path = path;
            return this;
        }

        public Builder appendPath(String path) {
            return appendEncodedPath(path == null ? null : encode(path, "/"));
        }

        public Builder appendEncodedPath(String path) {
            if (path == null) return this;
            String base = this.path == null ? "" : this.path;
            if (!base.endsWith("/") && !path.startsWith("/")) base += "/";
            if (base.endsWith("/") && path.startsWith("/")) path = path.substring(1);
            this.path = base + path;
            return this;
        }

        public Builder appendQueryParameter(String key, String value) {
            query.add(new String[] {key, value == null ? "" : value});
            return this;
        }

        public Builder clearQuery() {
            query.clear();
            return this;
        }

        public Builder fragment(String fragment) {
            this.fragment = fragment == null ? null : encode(fragment, null);
            return this;
        }

        public Uri build() {
            StringBuilder out = new StringBuilder();
            if (scheme != null) out.append(scheme).append(':');
            if (authority != null) out.append("//").append(authority);
            if (path != null) out.append(path);
            if (!query.isEmpty()) {
                out.append('?');
                for (int i = 0; i < query.size(); i++) {
                    if (i > 0) out.append('&');
                    out.append(encode(query.get(i)[0])).append('=').append(encode(query.get(i)[1]));
                }
            }
            if (fragment != null) out.append('#').append(fragment);
            return new Uri(out.toString());
        }

        @Override
        public String toString() {
            return build().toString();
        }
    }
}
