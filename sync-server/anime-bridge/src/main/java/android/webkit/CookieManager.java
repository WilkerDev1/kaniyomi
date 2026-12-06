package android.webkit;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.stream.Collectors;
import okhttp3.Cookie;
import okhttp3.HttpUrl;

/** Holds the cookies of every extension, in memory. The shared OkHttp client reads and writes them too. */
public class CookieManager {
    private static final CookieManager INSTANCE = new CookieManager();

    private final Map<String, Cookie> cookies = new LinkedHashMap<>();

    public static CookieManager getInstance() {
        return INSTANCE;
    }

    /** "a=1; b=2", or null when there are none. */
    public String getCookie(String url) {
        HttpUrl parsed = HttpUrl.parse(url);
        if (parsed == null) return null;
        String value = load(parsed).stream().map(c -> c.name() + "=" + c.value()).collect(Collectors.joining("; "));
        return value.isEmpty() ? null : value;
    }

    public void setCookie(String url, String value) {
        HttpUrl parsed = HttpUrl.parse(url);
        Cookie cookie = parsed == null ? null : Cookie.parse(parsed, value);
        if (cookie != null) save(List.of(cookie));
    }

    public synchronized void save(List<Cookie> received) {
        for (Cookie c : received) cookies.put(c.name() + '|' + c.domain() + '|' + c.path(), c);
    }

    public synchronized List<Cookie> load(HttpUrl url) {
        long now = System.currentTimeMillis();
        cookies.values().removeIf(c -> c.expiresAt() <= now);
        return cookies.values().stream().filter(c -> c.matches(url)).collect(Collectors.toList());
    }

    public synchronized void removeAllCookies(ValueCallback<Boolean> callback) {
        boolean removed = !cookies.isEmpty();
        cookies.clear();
        if (callback != null) callback.onReceiveValue(removed);
    }

    public void setAcceptCookie(boolean accept) {
    }

    public void flush() {
    }
}
