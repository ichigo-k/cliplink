//! Watches the Windows clipboard and applies incoming content to it.
//! Supports both text and images (PNG/JPEG screenshots, snips, etc.).

use crate::crypto::hash_hex;
use arboard::ImageData;
// Brings `write_image` into scope for PngEncoder in rgba_to_png.
use image::ImageEncoder;
use std::{
    borrow::Cow,
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

const POLL_INTERVAL: Duration = Duration::from_millis(250);
const SUPPRESSION_TTL: Duration = Duration::from_secs(5);
/// Some apps write the clipboard several times for one copy.
const REPEAT_WINDOW: Duration = Duration::from_secs(2);
/// Polls to keep retrying a clipboard that is locked or holds nothing we sync.
const MAX_READ_ATTEMPTS: u32 = 8;

// ─── Echo suppressor ─────────────────────────────────────────────────────────

/// Remembers content we just wrote ourselves, so the watcher can tell "the user
/// copied something" apart from "we applied what the phone sent" and not bounce
/// it straight back. Without this the two devices ping-pong forever.
#[derive(Clone, Default)]
pub struct EchoSuppressor {
    seen: Arc<Mutex<HashMap<String, Instant>>>,
    /// Sequence number and content hash of our latest write. Images need this:
    /// Windows hands them back re-encoded, so a content hash alone misses them.
    own_write: Arc<Mutex<Option<(u32, String)>>>,
    /// Held across a write, so the watcher never sees one half-recorded.
    io: Arc<Mutex<()>>,
}

impl EchoSuppressor {
    /// Runs a clipboard write, retrying while another app holds the clipboard,
    /// and remembers the result as ours.
    fn write(
        &self,
        hash: String,
        mut write: impl FnMut() -> Result<(), String>,
    ) -> Result<(), String> {
        let _io = self.io.lock().unwrap_or_else(|e| e.into_inner());
        self.suppress(&hash);
        let mut result = write();
        for _ in 0..5 {
            if result.is_ok() {
                break;
            }
            std::thread::sleep(Duration::from_millis(40));
            result = write();
        }
        if result.is_ok() {
            if let (Some(seq), Ok(mut own)) = (sequence_number(), self.own_write.lock()) {
                *own = Some((seq, hash));
            }
        }
        result
    }

    /// The hash of our own write, if `seq` is the change that write caused.
    fn own_hash(&self, seq: u32) -> Option<String> {
        let own = self.own_write.lock().ok()?;
        own.as_ref()
            .filter(|(s, _)| *s == seq)
            .map(|(_, hash)| hash.clone())
    }

    pub fn suppress(&self, hash: &str) {
        if let Ok(mut seen) = self.seen.lock() {
            seen.retain(|_, expiry| *expiry > Instant::now());
            seen.insert(hash.to_string(), Instant::now() + SUPPRESSION_TTL);
        }
    }

    /// True if this change was ours. Consumes the entry either way.
    pub fn should_ignore(&self, hash: &str) -> bool {
        let Ok(mut seen) = self.seen.lock() else {
            return false;
        };
        match seen.remove(hash) {
            Some(expiry) => expiry > Instant::now(),
            None => false,
        }
    }
}

// ─── Clipboard content type ───────────────────────────────────────────────────

/// Whatever was on the clipboard at a given moment.
#[derive(Clone, Debug)]
pub enum ClipboardContent {
    Text(String),
    /// Raw PNG bytes ready to send over the wire.
    Image(Vec<u8>),
}

/// Clipboard content before the comparatively slow PNG encode.
enum Raw {
    Text(String),
    Image(ImageData<'static>),
}

impl Raw {
    fn hash(&self) -> String {
        match self {
            Raw::Text(t) => hash_hex(t.as_bytes()),
            Raw::Image(img) => pixel_hash(img.width, img.height, &img.bytes),
        }
    }

    fn encode(self) -> Option<ClipboardContent> {
        match self {
            Raw::Text(t) => Some(ClipboardContent::Text(t)),
            Raw::Image(img) => rgba_to_png(&img).map(ClipboardContent::Image),
        }
    }
}

fn pixel_hash(width: usize, height: usize, rgba: &[u8]) -> String {
    format!("{width}x{height}:{}", hash_hex(rgba))
}

/// Changes every time anything writes the clipboard. `None` where the platform
/// has no such counter, and callers then compare content instead.
#[cfg(target_os = "windows")]
fn sequence_number() -> Option<u32> {
    clipboard_win::raw::seq_num().map(|n| n.get())
}

#[cfg(not(target_os = "windows"))]
fn sequence_number() -> Option<u32> {
    None
}

// ─── Read ─────────────────────────────────────────────────────────────────────

/// Reads the clipboard and returns whatever is there.
/// Priority: plain text > image.
///
/// Rich text is deliberately absent: arboard can *write* HTML (`set_html`) but
/// offers no way to read it back on any platform.
fn read_raw() -> Option<Raw> {
    let mut cb = arboard::Clipboard::new().ok()?;
    if let Ok(t) = cb.get_text() {
        if !t.is_empty() {
            return Some(Raw::Text(t));
        }
    }
    cb.get_image().ok().map(Raw::Image)
}

// ─── Write ────────────────────────────────────────────────────────────────────

/// Writes `text` to the clipboard and marks it so our own watcher ignores it.
pub fn apply_text(text: &str, suppressor: &EchoSuppressor) -> Result<(), String> {
    suppressor.write(hash_hex(text.as_bytes()), || {
        arboard::Clipboard::new()
            .and_then(|mut c| c.set_text(text.to_string()))
            .map_err(|e| format!("Could not write text to the clipboard: {e}"))
    })
}

/// Writes HTML + plain fallback to the clipboard (Windows CF_HTML format).
pub fn apply_html(html: &str, plain: &str, suppressor: &EchoSuppressor) -> Result<(), String> {
    // The watcher reads back the plain half, so that is what gets hashed.
    suppressor.write(hash_hex(plain.as_bytes()), || {
        arboard::Clipboard::new()
            .and_then(|mut c| c.set_html(html, Some(plain)))
            .map_err(|e| format!("Could not write HTML to the clipboard: {e}"))
    })
}

/// Decodes `image_bytes` and writes the image to the clipboard, suppressing
/// the resulting watcher event so we don't echo it back.
pub fn apply_image(image_bytes: &[u8], suppressor: &EchoSuppressor) -> Result<(), String> {
    let img = image::load_from_memory(image_bytes)
        .map_err(|e| format!("Could not decode image: {e}"))?
        .to_rgba8();
    let (width, height) = (img.width() as usize, img.height() as usize);
    let pixels = img.into_raw();

    suppressor.write(pixel_hash(width, height, &pixels), || {
        arboard::Clipboard::new()
            .and_then(|mut c| {
                c.set_image(ImageData {
                    width,
                    height,
                    bytes: Cow::Borrowed(&pixels),
                })
            })
            .map_err(|e| format!("Could not write image to the clipboard: {e}"))
    })
}

// ─── Watch ────────────────────────────────────────────────────────────────────

/// Polls for clipboard changes and calls `on_copy` with each new item.
///
/// On Windows the sequence number makes an idle poll nearly free, and lets a
/// repeat copy of the same content count as a copy. A dedicated OS thread
/// rather than a tokio task: `arboard` is blocking.
pub fn watch<F>(suppressor: EchoSuppressor, on_copy: F)
where
    F: Fn(ClipboardContent) + Send + 'static,
{
    std::thread::spawn(move || {
        let mut last_seq = sequence_number();
        let mut last_hash = read_raw().as_ref().map(Raw::hash).unwrap_or_default();
        let mut last_change = Instant::now();
        let mut attempts = 0;

        loop {
            std::thread::sleep(POLL_INTERVAL);

            let changed = {
                let _io = suppressor.io.lock().unwrap_or_else(|e| e.into_inner());
                let seq = sequence_number();
                if seq.is_some() && seq == last_seq {
                    continue;
                }
                if let Some(hash) = seq.and_then(|s| suppressor.own_hash(s)) {
                    suppressor.should_ignore(&hash);
                    last_seq = seq;
                    last_hash = hash;
                    last_change = Instant::now();
                    continue;
                }

                let Some(raw) = read_raw() else {
                    // Locked by another app, or a format we do not sync.
                    attempts += 1;
                    if attempts >= MAX_READ_ATTEMPTS {
                        last_seq = seq;
                        attempts = 0;
                    }
                    continue;
                };
                attempts = 0;
                last_seq = seq;

                let hash = raw.hash();
                let repeat = hash == last_hash;
                if repeat && (seq.is_none() || last_change.elapsed() < REPEAT_WINDOW) {
                    continue;
                }
                last_hash = hash.clone();
                last_change = Instant::now();
                if suppressor.should_ignore(&hash) {
                    continue;
                }
                raw
            };

            if let Some(content) = changed.encode() {
                on_copy(content);
            }
        }
    });
}

// ─── PNG helpers ─────────────────────────────────────────────────────────────

/// Encodes an arboard RGBA8 image as PNG bytes. Returns None on failure.
fn rgba_to_png(img: &ImageData<'_>) -> Option<Vec<u8>> {
    let mut buf = Vec::new();
    let encoder = image::codecs::png::PngEncoder::new(&mut buf);
    encoder
        .write_image(
            img.bytes.as_ref(),
            img.width as u32,
            img.height as u32,
            image::ExtendedColorType::Rgba8,
        )
        .ok()?;
    Some(buf)
}

/// Encode PNG bytes as a `data:image/png;base64,…` string for the UI.
pub fn png_to_data_url(png_bytes: &[u8]) -> String {
    use base64::{engine::general_purpose::STANDARD, Engine};
    format!("data:image/png;base64,{}", STANDARD.encode(png_bytes))
}

/// The inverse of `png_to_data_url`. `None` for an entry with no image.
pub fn data_url_to_bytes(data_url: &str) -> Option<Vec<u8>> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    let (_, encoded) = data_url.split_once(";base64,")?;
    STANDARD.decode(encoded).ok()
}

// ─── Tests ────────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn suppressed_content_is_ignored_exactly_once() {
        let suppressor = EchoSuppressor::default();
        suppressor.suppress("abc");
        assert!(
            suppressor.should_ignore("abc"),
            "write we just made should be ignored"
        );
        assert!(
            !suppressor.should_ignore("abc"),
            "second copy is a real user action"
        );
    }

    #[test]
    fn unrelated_content_is_never_ignored() {
        let suppressor = EchoSuppressor::default();
        suppressor.suppress("abc");
        assert!(!suppressor.should_ignore("xyz"));
    }
}
