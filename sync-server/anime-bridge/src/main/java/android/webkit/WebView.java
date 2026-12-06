package android.webkit;

import android.content.Context;
import android.view.View;
import java.util.Map;

/**
 * There is no browser here, so creating one fails. Extensions that can only find a video by
 * rendering the page lose that server; the others of the same episode still work.
 */
public class WebView extends View {
    public WebView(Context context) {
        super(context);
        throw new UnsupportedOperationException("WebView is not available outside Android");
    }

    public WebSettings getSettings() {
        return new WebSettings();
    }

    public void setWebViewClient(WebViewClient client) {
    }

    public void addJavascriptInterface(Object object, String name) {
    }

    public void evaluateJavascript(String script, ValueCallback<String> resultCallback) {
    }

    public void loadUrl(String url) {
    }

    public void loadUrl(String url, Map<String, String> additionalHttpHeaders) {
    }

    public void loadDataWithBaseURL(String baseUrl, String data, String mimeType, String encoding, String historyUrl) {
    }

    public void stopLoading() {
    }

    public void destroy() {
    }
}
