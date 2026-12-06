@file:JvmName("FactoryKt")

package uy.kohesive.injekt.api

import java.lang.reflect.ParameterizedType
import java.lang.reflect.Type
import java.util.concurrent.ConcurrentHashMap

class InjektionException(message: String) : RuntimeException(message)

interface TypeReference<T> {
    val type: Type
}

/** Captures `T` in the generic superclass of an anonymous subclass. */
abstract class FullTypeReference<T> protected constructor() : TypeReference<T> {
    override val type: Type =
        (javaClass.genericSuperclass as? ParameterizedType)?.actualTypeArguments?.get(0)
            ?: throw InjektionException("Type reference without actual type information")
}

inline fun <reified T : Any> fullType(): FullTypeReference<T> = object : FullTypeReference<T>() {}

interface InjektFactory {
    fun <R : Any> getInstance(forType: Type): R
    fun <R : Any> getInstanceOrElse(forType: Type, default: R): R
    fun <R : Any> getInstanceOrElse(forType: Type, default: () -> R): R
    fun <R : Any> getInstanceOrNull(forType: Type): R?
}

open class InjektScope : InjektFactory {

    private val instances = ConcurrentHashMap<Type, Any>()

    fun <T : Any> addSingleton(forType: TypeReference<T>, singleInstance: T) {
        instances[forType.type] = singleInstance
    }

    /** Falls back to any singleton of a subtype, so `Context` resolves to the `Application`. */
    @Suppress("UNCHECKED_CAST")
    override fun <R : Any> getInstanceOrNull(forType: Type): R? =
        (instances[forType] ?: (forType as? Class<*>)?.let { c -> instances.values.firstOrNull(c::isInstance) }) as R?

    override fun <R : Any> getInstance(forType: Type): R =
        getInstanceOrNull(forType) ?: throw InjektionException("No registered instance or factory for type $forType")

    override fun <R : Any> getInstanceOrElse(forType: Type, default: R): R = getInstanceOrNull(forType) ?: default

    override fun <R : Any> getInstanceOrElse(forType: Type, default: () -> R): R =
        getInstanceOrNull(forType) ?: default()
}

inline fun <reified R : Any> InjektFactory.get(): R = getInstance(fullType<R>().type)

inline fun <reified T : Any> InjektScope.addSingleton(singleInstance: T) =
    addSingleton(fullType<T>(), singleInstance)
