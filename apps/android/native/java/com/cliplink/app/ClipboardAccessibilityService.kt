package com.cliplink.app

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.AccessibilityServiceInfo
import android.content.ClipboardManager
import android.content.Context
import android.graphics.PixelFormat
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.provider.OpenableColumns
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import android.view.accessibility.AccessibilityEvent
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.modules.core.DeviceEventManagerModule
import java.io.File

/**
 * Notices when the user copies something in any app and hands it to JS, which
 * sends it to the PC.
 *
 * WHY IT WORKS THIS WAY:
 * Since Android 10 only the app with input focus may read the clipboard, and
 * clipboard listeners are not called for anyone else. An accessibility service
 * is not exempt. What it can do is see that "Copy" was tapped, and then own a
 * window that holds focus for the instant the read takes.
 *
 * So there are two halves: spot a copy (onAccessibilityEvent), then read it
 * from behind an invisible one-pixel window (readWithFocus).
 *
 * Two events reach JS:
 *   onClipboardChanged       the clip text
 *   onClipboardImageChanged  { path, mime, size } for a copied image, the
 *                            bytes already copied into our cache
 *
 * NOTE: Button labels are compared with the word for "copy" and dropped. Clips
 * an app marks as sensitive, as password managers do, are never read further.
 */
class ClipboardAccessibilityService : AccessibilityService() {

    private val handler = Handler(Looper.getMainLooper())
    private val read = Runnable { readWithFocus() }
    private var clipboardManager: ClipboardManager? = null
    private var clipListener: ClipboardManager.OnPrimaryClipChangedListener? = null
    private var focusWindow: View? = null
    private var lastReadAt = 0L
    private var copyWords: List<String> = emptyList()

    override fun onServiceConnected() {
        serviceInfo = serviceInfo?.also { info ->
            info.eventTypes = AccessibilityEvent.TYPE_VIEW_CLICKED or
                AccessibilityEvent.TYPE_NOTIFICATION_STATE_CHANGED or
                AccessibilityEvent.TYPE_ANNOUNCEMENT
            info.feedbackType = AccessibilityServiceInfo.FEEDBACK_GENERIC
            info.notificationTimeout = 0
        }

        // The phone's own words, so this is not limited to English.
        copyWords = (listOf(android.R.string.copy, android.R.string.cut, android.R.string.copyUrl)
            .map { getString(it) } + listOf("copy", "copied", "cut"))
            .map { it.trim().lowercase() }
            .filter { it.isNotEmpty() }
            .distinct()

        clipboardManager = getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
        // Enough by itself before Android 10, and while ClipLink has focus.
        clipListener = ClipboardManager.OnPrimaryClipChangedListener { emitClipboardChange() }
        clipboardManager?.addPrimaryClipChangedListener(clipListener!!)

        instance = this
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return
        if (event.packageName == packageName) return

        val tapped = event.eventType == AccessibilityEvent.TYPE_VIEW_CLICKED
        // This event type also carries real notifications; only toasts matter.
        if (event.eventType == AccessibilityEvent.TYPE_NOTIFICATION_STATE_CHANGED &&
            event.className?.contains("Toast") != true
        ) return
        // The "Copied" message that follows a tap already dealt with.
        if (!tapped && SystemClock.uptimeMillis() - lastReadAt < REPEAT_WINDOW_MS) return

        val labels = event.text.orEmpty() + listOfNotNull(event.contentDescription)
        if (labels.none(::meansCopy)) return

        // The source app writes the clipboard after the tap, not during it.
        handler.removeCallbacks(read)
        handler.postDelayed(read, SETTLE_MS)
    }

    private fun meansCopy(label: CharSequence?): Boolean {
        if (label == null || label.length > MAX_LABEL_LENGTH) return false
        val text = label.toString().trim().lowercase()
        return copyWords.any { word ->
            // Short words like "cut" turn up inside others, so match them whole.
            if (word.length <= 3 && word.all { it in 'a'..'z' }) text == word else word in text
        }
    }

    /**
     * Reads the clipboard from a window that briefly holds focus. It is one
     * transparent pixel, takes no touches, and leaves the keyboard alone.
     */
    private fun readWithFocus() {
        if (focusWindow != null) return
        val windows = getSystemService(Context.WINDOW_SERVICE) as? WindowManager ?: return

        val view = object : View(this) {
            override fun onWindowFocusChanged(hasWindowFocus: Boolean) {
                super.onWindowFocusChanged(hasWindowFocus)
                if (!hasWindowFocus || focusWindow !== this) return
                emitClipboardChange()
                lastReadAt = SystemClock.uptimeMillis()
                // Not from inside its own callback.
                handler.post { closeFocusWindow() }
            }
        }
        val params = WindowManager.LayoutParams(
            1,
            1,
            WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE or
                WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL or
                WindowManager.LayoutParams.FLAG_ALT_FOCUSABLE_IM,
            PixelFormat.TRANSLUCENT
        ).apply { gravity = Gravity.TOP or Gravity.START }

        focusWindow = view
        try {
            windows.addView(view, params)
        } catch (_: Exception) {
            focusWindow = null
            return
        }
        // If focus never comes, do not keep it from the app being used.
        handler.postDelayed({ if (focusWindow === view) closeFocusWindow() }, FOCUS_TIMEOUT_MS)
    }

    private fun closeFocusWindow() {
        val view = focusWindow ?: return
        focusWindow = null
        try {
            (getSystemService(Context.WINDOW_SERVICE) as? WindowManager)?.removeViewImmediate(view)
        } catch (_: Exception) {
            // Already gone.
        }
    }

    override fun onInterrupt() {
        // Required override — nothing to do.
    }

    override fun onDestroy() {
        handler.removeCallbacksAndMessages(null)
        closeFocusWindow()
        clipListener?.let { clipboardManager?.removePrimaryClipChangedListener(it) }
        clipboardManager = null
        clipListener = null
        instance = null
        super.onDestroy()
    }

    private fun emitClipboardChange() {
        val clip = try {
            clipboardManager?.primaryClip
        } catch (_: Exception) {
            null
        } ?: return
        if (clip.itemCount == 0) return
        if (clip.description?.extras?.getBoolean(SENSITIVE_FLAG) == true) return

        val item = try {
            clip.getItemAt(0)
        } catch (_: Exception) {
            null
        } ?: return

        // Text wins whenever the clip carries any. This matches the desktop's
        // "plain text > image" ordering in clipboard.rs, so both ends agree on
        // what a clip that has both actually is.
        val text = try {
            item.text?.toString()?.takeIf { it.isNotBlank() }
        } catch (_: Exception) {
            null
        }
        if (text != null) {
            emit("onClipboardChanged", text)
            return
        }

        emitImage(item.uri ?: return)
    }

    /**
     * Copies a clipboard image into our own cache and tells JS where it is.
     *
     * The bytes are copied rather than the URI forwarded for the same reason
     * ShareModule copies: the read grant that comes with a clip is not
     * something JS can rely on still holding by the time it opens the stream,
     * and the URI can point into another app's private storage.
     */
    private fun emitImage(uri: Uri) {
        // Checked before the copy rather than after: with no live bridge nobody
        // will ever read the file, so there is no point writing one.
        val ctx = liveContext() ?: return

        val resolver = applicationContext.contentResolver
        val mime = try {
            resolver.getType(uri)
        } catch (_: Exception) {
            null
        } ?: return
        if (!mime.startsWith("image/")) return

        // Android can fire the listener more than once for a single copy.
        if (uri.toString() == lastImageUri) return

        val name = displayName(uri) ?: "clipboard-${System.currentTimeMillis()}"
        val dir = File(cacheDir, "clipboard").apply { mkdirs() }
        val dest = File(dir, "${System.currentTimeMillis()}-$name")

        val copied = try {
            resolver.openInputStream(uri)?.use { input ->
                dest.outputStream().use { output -> input.copyTo(output) }
            } != null
        } catch (_: Exception) {
            false
        }

        if (!copied || dest.length() == 0L) {
            dest.delete()
            return
        }

        lastImageUri = uri.toString()

        val payload = Arguments.createMap().apply {
            putString("path", "file://${dest.absolutePath}")
            putString("mime", mime)
            putDouble("size", dest.length().toDouble())
        }

        try {
            ctx.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                ?.emit("onClipboardImageChanged", payload)
        } catch (_: Exception) {
            // The bridge died between the check and the call, so JS will never
            // read this copy. Do not leave it sitting in the cache.
            dest.delete()
        }
    }

    private fun emit(event: String, value: String) {
        val ctx = liveContext() ?: return
        try {
            ctx.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                ?.emit(event, value)
        } catch (_: Exception) {
            // Nothing the user can act on, and see liveContext for why throwing
            // out of here is the one thing we must not do.
        }
    }

    /**
     * The React context, but only while JS can actually receive from it.
     *
     * The service outlives the activity, so a clip can arrive long after the
     * context it was handed has been torn down, and getJSModule throws in that
     * state. Everything here runs inside an OnPrimaryClipChangedListener
     * callback, so an escaping exception takes the listener down with it and
     * clipboard sync stays dead until the accessibility service is toggled off
     * and on again in system settings. ShareModule.flushPending guards the same
     * way for the same reason.
     */
    private fun liveContext(): ReactApplicationContext? =
        reactContext?.takeIf { it.hasActiveReactInstance() }

    private fun displayName(uri: Uri): String? = try {
        applicationContext.contentResolver.query(uri, null, null, null, null)?.use { c ->
            val i = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
            if (i >= 0 && c.moveToFirst()) c.getString(i) else null
        } ?: uri.lastPathSegment
    } catch (_: Exception) {
        uri.lastPathSegment
    }

    companion object {
        /** ClipDescription.EXTRA_IS_SENSITIVE, which needs API 33 to name. */
        private const val SENSITIVE_FLAG = "android.content.extra.IS_SENSITIVE"

        /** Longer than any button; anything more is content, not a label. */
        private const val MAX_LABEL_LENGTH = 40
        private const val SETTLE_MS = 300L
        private const val REPEAT_WINDOW_MS = 1500L
        private const val FOCUS_TIMEOUT_MS = 1000L

        /** Held so the native module can check service state without a Context lookup. */
        @Volatile
        var instance: ClipboardAccessibilityService? = null

        /** Set by ClipboardModule once the React context is ready. */
        @Volatile
        var reactContext: ReactApplicationContext? = null

        /** Guards against the listener firing twice for one copy. */
        @Volatile
        private var lastImageUri: String? = null
    }
}
