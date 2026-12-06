package uy.kohesive.injekt

import uy.kohesive.injekt.api.InjektScope
import uy.kohesive.injekt.api.fullType

/**
 * Minimal stand-in for https://github.com/kohesive/injekt with the JVM signatures that extension
 * APKs link against. The host registers the few singletons it offers in `ApkExtensionHost`.
 */
val Injekt: InjektScope = InjektScope()

inline fun <reified T : Any> injectLazy(): Lazy<T> = lazy { Injekt.getInstance(fullType<T>().type) }

inline fun <reified T : Any> injectValue(): Lazy<T> = lazyOf(Injekt.getInstance(fullType<T>().type))
