package android.util;

import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.Map;

public class LruCache<K, V> {
    private final LinkedHashMap<K, V> map = new LinkedHashMap<>(0, 0.75f, true);
    private final int maxSize;
    private int size;

    public LruCache(int maxSize) {
        if (maxSize <= 0) throw new IllegalArgumentException("maxSize <= 0");
        this.maxSize = maxSize;
    }

    protected int sizeOf(K key, V value) {
        return 1;
    }

    protected V create(K key) {
        return null;
    }

    public final synchronized V get(K key) {
        V value = map.get(key);
        if (value == null) {
            value = create(key);
            if (value != null) put(key, value);
        }
        return value;
    }

    public final synchronized V put(K key, V value) {
        V previous = map.put(key, value);
        if (previous != null) size -= sizeOf(key, previous);
        size += sizeOf(key, value);
        Iterator<Map.Entry<K, V>> eldest = map.entrySet().iterator();
        while (size > maxSize && eldest.hasNext()) {
            Map.Entry<K, V> entry = eldest.next();
            size -= sizeOf(entry.getKey(), entry.getValue());
            eldest.remove();
        }
        return previous;
    }

    public final synchronized V remove(K key) {
        V previous = map.remove(key);
        if (previous != null) size -= sizeOf(key, previous);
        return previous;
    }

    public final synchronized void evictAll() {
        map.clear();
        size = 0;
    }

    public final synchronized int size() {
        return size;
    }

    public final int maxSize() {
        return maxSize;
    }

    public final synchronized Map<K, V> snapshot() {
        return new LinkedHashMap<>(map);
    }
}
