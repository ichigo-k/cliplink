package com.cliplink.app

import android.app.Activity
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.widget.Toast

/**
 * An invisible activity that sends something to the PC and gets out of the way.
 *
 * Android only lets the focused app read the clipboard, so a tile or a
 * background service cannot. This takes focus for an instant, reads, and
 * finishes. Two ways in:
 *   - the Quick Settings tile: sends the current clipboard
 *   - "Send to PC" in the text selection menu: sends the selected text
 */
class QuickSendActivity : Activity() {

    private var handled = false

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        // onResume is too early: the clipboard still reads as empty there.
        if (!hasFocus || handled) return
        handled = true

        if (intent.action == Intent.ACTION_PROCESS_TEXT) {
            val text = intent.getCharSequenceExtra(Intent.EXTRA_PROCESS_TEXT)
            deliver(Intent(Intent.ACTION_SEND).putExtra(Intent.EXTRA_TEXT, text?.toString()))
        } else {
            deliver(clipboardIntent())
        }
        finish()
    }

    /** The clipboard in the shape ShareModule already knows how to read. */
    private fun clipboardIntent(): Intent? {
        val manager = getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
        val item = manager?.primaryClip?.takeIf { it.itemCount > 0 }?.getItemAt(0) ?: return null
        val send = Intent(Intent.ACTION_SEND)
        val text = item.text?.toString()
        return when {
            !text.isNullOrBlank() -> send.putExtra(Intent.EXTRA_TEXT, text)
            item.uri != null -> send.putExtra(Intent.EXTRA_STREAM, item.uri)
            else -> null
        }
    }

    private fun deliver(send: Intent?) {
        val captured = send != null && ShareModule.handleIntent(this, send)
        if (!captured) {
            Toast.makeText(this, "Nothing to send", Toast.LENGTH_SHORT).show()
            return
        }
        if (ShareModule.isRunning()) {
            Toast.makeText(this, "Sending to your PC", Toast.LENGTH_SHORT).show()
        } else {
            // Nothing is running to send it yet; opening the app picks it up.
            packageManager.getLaunchIntentForPackage(packageName)?.let(::startActivity)
        }
    }
}
