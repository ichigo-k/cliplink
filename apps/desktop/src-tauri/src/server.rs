//! The LAN sync server. The desktop listens; phones connect to it.
//!
//! Binds `0.0.0.0` so any device on the same network can reach it, which is the
//! whole point — but it also means the nonce check in `handshake` is the only
//! thing standing between a stranger on the same Wi-Fi and your clipboard.

use crate::{
    crypto::{hash_hex, Identity, SessionKey},
    protocol::{
        Clip, FileAck, FileChunk, FileStart, HelloAck, Inbound, ProtocolError, DEFAULT_PORT,
        FEATURE_CLIP_ACK, IDLE_TIMEOUT_SECS, MAX_FILE_CHUNK_BYTES, MAX_IMAGE_PAYLOAD_BYTES,
        MAX_TEXT_PAYLOAD_BYTES, PAIRING_TTL_SECS,
    },
    settings::{PairedDevice, Settings},
};
use futures_util::{Sink, SinkExt, StreamExt};
use rand::{distributions::Alphanumeric, Rng};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    path::PathBuf,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex, OnceLock,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{net::TcpListener, sync::broadcast, time::Instant};
use tokio_tungstenite::tungstenite::{protocol::WebSocketConfig, Message as WsMessage};

/// Clips held for a phone that is away, before the oldest fall off.
const MAX_OUTBOX_CLIPS: usize = 20;
/// Same, by size, so a run of screenshots cannot eat the machine's memory.
const MAX_OUTBOX_BYTES: usize = 40 * 1024 * 1024;
/// Clip IDs remembered so a re-send after a lost ack is not applied twice.
const MAX_RECENT_IDS: usize = 128;
/// Room for the largest clip once it is encrypted and base64-encoded.
const MAX_FRAME_BYTES: usize = 64 * 1024 * 1024;

/// A local copy on its way out.
#[derive(Clone)]
pub struct OutgoingClip {
    pub id: String,
    pub origin: String,
    pub content_type: String,
    pub text: String,
    pub image_png: Option<Arc<Vec<u8>>>,
    pub sent_at: u64,
}

impl OutgoingClip {
    fn bytes(&self) -> &[u8] {
        match &self.image_png {
            Some(png) => png,
            None => self.text.as_bytes(),
        }
    }
}

/// A file transfer initiated from the PC to phone(s).
#[derive(Clone)]
pub struct OutgoingFile {
    pub transfer_id: String,
    pub file_name: String,
    pub data: Vec<u8>,
    pub mime_type: String,
}

/// Everything the broadcast channel can carry.
#[derive(Clone)]
pub enum OutgoingMessage {
    Clip(OutgoingClip),
    File(OutgoingFile),
    /// Dismiss a notification on the phone (sent from the PC).
    NotificationDismiss {
        key: String,
    },
    /// The user removed this phone; its live session must end.
    Unpaired {
        device_id: String,
    },
}

/// A decrypted clip that arrived from a phone.
pub struct InboundClip {
    pub origin: String,
    pub content_type: String,
    pub text: String,
    pub plain: String,
    pub image_png: Option<Vec<u8>>,
    pub sent_at: u64,
    pub replayed: bool,
}

/// A complete file that arrived from a phone (all chunks assembled).
pub struct InboundFile {
    pub origin: String,
    pub file_name: String,
    pub mime_type: String,
    pub data: Vec<u8>,
}

pub struct ServerState {
    pub device_id: String,
    pub identity: Identity,
    pub settings: Mutex<Settings>,
    pub settings_dir: PathBuf,
    pub pending_nonces: Mutex<HashMap<String, u64>>,
    pub outgoing: broadcast::Sender<OutgoingMessage>,
    pub host_resolver: Arc<dyn Fn() -> Vec<String> + Send + Sync>,
    /// When the user last copied something on this PC.
    pub last_local_copy: AtomicU64,
    /// Called whenever `sync_status` may have changed.
    pub on_status_change: OnceLock<Box<dyn Fn() + Send + Sync>>,
    /// Open sessions per phone. A count, because a reconnecting phone's new
    /// socket often opens before its old one is noticed as dead.
    sessions: Mutex<HashMap<String, usize>>,
    /// Clips each phone has not confirmed yet, oldest first.
    outbox: Mutex<HashMap<String, VecDeque<OutgoingClip>>>,
    recent_ids: Mutex<VecDeque<String>>,
}

/// What the UI needs to say honestly whether things are syncing.
#[derive(serde::Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct SyncStatus {
    pub online: Vec<String>,
    /// IDs of clips some paired phone has yet to receive.
    pub pending: Vec<String>,
}

/// Marks a phone online for as long as it is held.
struct Session {
    state: Arc<ServerState>,
    device_id: String,
}

impl Session {
    fn open(state: &Arc<ServerState>, device_id: &str) -> Self {
        if let Ok(mut sessions) = state.sessions.lock() {
            *sessions.entry(device_id.to_string()).or_default() += 1;
        }
        state.status_changed();
        Session {
            state: Arc::clone(state),
            device_id: device_id.to_string(),
        }
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        if let Ok(mut sessions) = self.state.sessions.lock() {
            if let Some(count) = sessions.get_mut(&self.device_id) {
                *count -= 1;
                if *count == 0 {
                    sessions.remove(&self.device_id);
                }
            }
        }
        if let Ok(mut settings) = self.state.settings.lock() {
            settings.update_last_seen(&self.device_id, now());
            let _ = settings.save(&self.state.settings_dir);
        }
        self.state.status_changed();
    }
}

impl ServerState {
    pub fn new(
        settings: Settings,
        settings_dir: PathBuf,
        host_resolver: Arc<dyn Fn() -> Vec<String> + Send + Sync>,
    ) -> Self {
        let identity = settings.identity();
        let device_id = format!(
            "win-{}",
            &hash_hex(identity.public_key_b64().as_bytes())[..8]
        );
        let (outgoing, _) = broadcast::channel::<OutgoingMessage>(64);

        ServerState {
            device_id,
            identity,
            settings: Mutex::new(settings),
            settings_dir,
            pending_nonces: Mutex::new(HashMap::new()),
            outgoing,
            host_resolver,
            last_local_copy: AtomicU64::new(0),
            on_status_change: OnceLock::new(),
            sessions: Mutex::new(HashMap::new()),
            outbox: Mutex::new(HashMap::new()),
            recent_ids: Mutex::new(VecDeque::new()),
        }
    }

    fn status_changed(&self) {
        if let Some(notify) = self.on_status_change.get() {
            notify();
        }
    }

    pub fn sync_status(&self) -> SyncStatus {
        let online = self
            .sessions
            .lock()
            .map(|s| s.keys().cloned().collect())
            .unwrap_or_default();
        let pending: HashSet<String> = self
            .outbox
            .lock()
            .map(|o| o.values().flatten().map(|c| c.id.clone()).collect())
            .unwrap_or_default();
        SyncStatus {
            online,
            pending: pending.into_iter().collect(),
        }
    }

    /// Sends a local copy to every paired phone, holding it for any that are
    /// away. Returns false if it is too large to sync.
    pub fn publish_clip(&self, clip: OutgoingClip) -> bool {
        self.last_local_copy.store(clip.sent_at, Ordering::Relaxed);
        let cap = if clip.image_png.is_some() {
            MAX_IMAGE_PAYLOAD_BYTES
        } else {
            MAX_TEXT_PAYLOAD_BYTES
        };
        if clip.bytes().len() > cap {
            return false;
        }

        let devices: Vec<String> = self
            .settings
            .lock()
            .map(|s| {
                s.paired_devices
                    .iter()
                    .map(|d| d.device_id.clone())
                    .collect()
            })
            .unwrap_or_default();
        if let Ok(mut outbox) = self.outbox.lock() {
            for device in devices {
                enqueue(outbox.entry(device).or_default(), clip.clone());
            }
        }
        let _ = self.outgoing.send(OutgoingMessage::Clip(clip));
        self.status_changed();
        true
    }

    fn queued_for(&self, device_id: &str) -> Vec<OutgoingClip> {
        self.outbox
            .lock()
            .ok()
            .and_then(|o| o.get(device_id).map(|q| q.iter().cloned().collect()))
            .unwrap_or_default()
    }

    fn delivered(&self, device_id: &str, clip_id: &str) {
        if let Ok(mut outbox) = self.outbox.lock() {
            if let Some(queue) = outbox.get_mut(device_id) {
                queue.retain(|c| c.id != clip_id);
            }
        }
        self.status_changed();
    }

    /// Ends a removed phone's session and drops whatever was waiting for it.
    pub fn forget_device(&self, device_id: &str) {
        if let Ok(mut outbox) = self.outbox.lock() {
            outbox.remove(device_id);
        }
        let _ = self.outgoing.send(OutgoingMessage::Unpaired {
            device_id: device_id.to_string(),
        });
        self.status_changed();
    }

    /// True the first time an ID is seen.
    fn is_new_clip(&self, id: &str) -> bool {
        let Ok(mut recent) = self.recent_ids.lock() else {
            return true;
        };
        if recent.iter().any(|seen| seen == id) {
            return false;
        }
        recent.push_back(id.to_string());
        if recent.len() > MAX_RECENT_IDS {
            recent.pop_front();
        }
        true
    }

    pub fn device_name(&self) -> String {
        self.settings
            .lock()
            .map(|s| s.device_name.clone())
            .unwrap_or_else(|_| "This Windows PC".into())
    }

    /// Mints a single-use nonce for a QR code and forgets any that have expired.
    pub fn issue_nonce(&self) -> (String, u64) {
        let nonce: String = rand::thread_rng()
            .sample_iter(&Alphanumeric)
            .take(32)
            .map(char::from)
            .collect();
        let expires_at = now() + PAIRING_TTL_SECS;

        if let Ok(mut pending) = self.pending_nonces.lock() {
            pending.retain(|_, expiry| *expiry > now());
            pending.insert(nonce.clone(), expires_at);
        }
        (nonce, expires_at)
    }

    fn claim_nonce(&self, nonce: &str) -> bool {
        let Ok(mut pending) = self.pending_nonces.lock() else {
            return false;
        };
        pending.remove(nonce).is_some_and(|expiry| expiry > now())
    }

    fn is_known_device(&self, public_key: &str) -> bool {
        self.settings
            .lock()
            .map(|s| s.paired_devices.iter().any(|d| d.public_key == public_key))
            .unwrap_or(false)
    }

    pub fn remember_device(&self, device: PairedDevice) -> PairedDevice {
        if let Ok(mut settings) = self.settings.lock() {
            let device = settings.remember(device);
            let _ = settings.save(&self.settings_dir);
            return device;
        }
        device
    }
}

fn enqueue(queue: &mut VecDeque<OutgoingClip>, clip: OutgoingClip) {
    queue.push_back(clip);
    let mut bytes: usize = queue.iter().map(|c| c.bytes().len()).sum();
    while queue.len() > MAX_OUTBOX_CLIPS || (bytes > MAX_OUTBOX_BYTES && queue.len() > 1) {
        if let Some(dropped) = queue.pop_front() {
            bytes -= dropped.bytes().len();
        }
    }
}

/// Serializes a file frame with the `type` field the phone dispatches on. The
/// structs carry none, because on the way in serde consumes it as the enum tag.
fn file_frame<T: serde::Serialize>(kind: &str, body: &T) -> Result<WsMessage, String> {
    let mut frame = serde_json::to_value(body).map_err(|e| e.to_string())?;
    frame["type"] = kind.into();
    Ok(WsMessage::text(frame.to_string()))
}

async fn send_clip<W>(
    write: &mut W,
    key: &SessionKey,
    clip: &OutgoingClip,
    replayed: bool,
) -> Result<(), String>
where
    W: Sink<WsMessage> + Unpin,
    W::Error: std::fmt::Display,
{
    let raw = clip.bytes();
    let frame = Clip {
        kind: "clip".into(),
        id: clip.id.clone(),
        origin: clip.origin.clone(),
        content_type: clip.content_type.clone(),
        hash: hash_hex(raw),
        sent_at: clip.sent_at,
        payload: key.seal(raw).map_err(|_| "could not encrypt clip")?,
        replayed,
    };
    let json = serde_json::to_string(&frame).map_err(|e| e.to_string())?;
    write
        .send(WsMessage::text(json))
        .await
        .map_err(|e| e.to_string())
}

/// Spawns the accept loop. Returns immediately; the listener runs until exit.
pub fn start<F, G, H, N>(
    state: Arc<ServerState>,
    on_clip: F,
    on_file: H,
    on_notification: N,
    on_paired: G,
) where
    F: Fn(InboundClip) + Send + Sync + 'static,
    G: Fn(PairedDevice) + Send + Sync + 'static,
    H: Fn(InboundFile) + Send + Sync + 'static,
    N: Fn(crate::protocol::PhoneNotification) + Send + Sync + 'static,
{
    let on_clip = Arc::new(on_clip);
    let on_file = Arc::new(on_file);
    let on_notification = Arc::new(on_notification);
    let on_paired = Arc::new(on_paired);

    std::thread::spawn(move || {
        let runtime = match tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
        {
            Ok(runtime) => runtime,
            Err(e) => {
                eprintln!("ClipLink: could not start the async runtime: {e}");
                return;
            }
        };

        runtime.block_on(async move {
            let listener = match TcpListener::bind(("0.0.0.0", DEFAULT_PORT)).await {
                Ok(listener) => listener,
                Err(e) => {
                    eprintln!("ClipLink: port {DEFAULT_PORT} is unavailable ({e}). Is ClipLink already running?");
                    return;
                }
            };

            loop {
                // One failed accept must not stop the server for good.
                let Ok((stream, peer)) = listener.accept().await else {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    continue;
                };
                let state           = Arc::clone(&state);
                let on_clip         = Arc::clone(&on_clip);
                let on_file         = Arc::clone(&on_file);
                let on_notification = Arc::clone(&on_notification);
                let on_paired       = Arc::clone(&on_paired);
                let peer_ip         = peer.ip().to_string();

                tokio::spawn(async move {
                    if let Err(e) = serve(stream, peer_ip, state, on_clip, on_file, on_notification, on_paired).await {
                        eprintln!("ClipLink: session with {peer} ended: {e}");
                    }
                });
            }
        });
    });
}

async fn serve(
    stream: tokio::net::TcpStream,
    peer_ip: String,
    state: Arc<ServerState>,
    on_clip: Arc<impl Fn(InboundClip) + Send + Sync + 'static>,
    on_file: Arc<impl Fn(InboundFile) + Send + Sync + 'static>,
    on_notification: Arc<impl Fn(crate::protocol::PhoneNotification) + Send + Sync + 'static>,
    on_paired: Arc<impl Fn(PairedDevice) + Send + Sync + 'static>,
) -> Result<(), String> {
    let config = WebSocketConfig {
        max_message_size: Some(MAX_FRAME_BYTES),
        max_frame_size: Some(MAX_FRAME_BYTES),
        ..Default::default()
    };
    let ws = tokio_tungstenite::accept_async_with_config(stream, Some(config))
        .await
        .map_err(|e| e.to_string())?;
    let (mut write, mut read) = ws.split();

    // Handshake first.
    let first = read
        .next()
        .await
        .ok_or("closed before handshake")?
        .map_err(|e| e.to_string())?;
    let hello = match serde_json::from_str::<Inbound>(first.to_text().map_err(|e| e.to_string())?) {
        Ok(Inbound::Hello(hello)) => hello,
        _ => return Err("first frame was not a hello".into()),
    };

    // A phone re-sends its original nonce on every reconnect, by then long
    // spent, so a nonce that still claims means the user just scanned a code.
    let just_scanned = state.claim_nonce(&hello.nonce);
    if !just_scanned && !state.is_known_device(&hello.public_key) {
        let refusal = ProtocolError::new(
            "nonce_expired",
            "That pairing code expired. Refresh it on your PC.",
        );
        let _ = write
            .send(WsMessage::text(
                serde_json::to_string(&refusal).unwrap_or_default(),
            ))
            .await;
        return Err(format!("rejected pairing attempt from {}", hello.device_id));
    }

    let key = state
        .identity
        .session_key(&hello.public_key)
        .map_err(|_| "bad public key")?;

    let paired_device = state.remember_device(PairedDevice {
        device_id: hello.device_id.clone(),
        device_name: hello.device_name.clone(),
        public_key: hello.public_key.clone(),
        paired_at: now(),
        last_host: Some(peer_ip.clone()),
        last_seen: Some(now()),
    });
    if just_scanned {
        on_paired(paired_device);
    }

    let ack = HelloAck {
        kind: "hello-ack",
        device_id: state.device_id.clone(),
        device_name: state.device_name(),
        public_key: state.identity.public_key_b64(),
        hosts: (state.host_resolver)(),
        features: vec![FEATURE_CLIP_ACK],
    };
    write
        .send(WsMessage::text(
            serde_json::to_string(&ack).map_err(|e| e.to_string())?,
        ))
        .await
        .map_err(|e| e.to_string())?;

    let device_id = hello.device_id.clone();
    let acks_clips = hello.features.iter().any(|f| f == FEATURE_CLIP_ACK);
    let mut outgoing = state.outgoing.subscribe();
    let _session = Session::open(&state, &device_id);

    // Whatever was copied while this phone was away. A clip published right now
    // can go out twice; the phone drops the duplicate ID.
    for clip in state.queued_for(&device_id) {
        send_clip(&mut write, &key, &clip, true).await?;
        if !acks_clips {
            state.delivered(&device_id, &clip.id);
        }
    }

    let idle_limit = Duration::from_secs(IDLE_TIMEOUT_SECS);
    let mut last_inbound = Instant::now();

    // In-progress file transfers: transfer_id → (meta, assembled chunks)
    struct FileBuffer {
        meta: FileStart,
        chunks: HashMap<u32, Vec<u8>>,
    }
    let mut file_buffers: HashMap<String, FileBuffer> = HashMap::new();

    loop {
        tokio::select! {
            _ = tokio::time::sleep_until(last_inbound + idle_limit) => {
                return Err("phone went silent".into());
            }

            frame = read.next() => {
                last_inbound = Instant::now();
                let Some(frame) = frame else { return Ok(()) };
                let frame = frame.map_err(|e| e.to_string())?;
                if frame.is_close() { return Ok(()); }
                let Ok(text) = frame.to_text() else { continue };

                match serde_json::from_str::<Inbound>(text) {
                    Ok(Inbound::Clip(clip)) => {
                        if clip.origin == state.device_id { continue; }
                        let Ok(plaintext) = key.open(&clip.payload) else {
                            let err = ProtocolError::new("decrypt_failed", "Could not decrypt. Re-pair.");
                            let _ = write.send(WsMessage::text(serde_json::to_string(&err).unwrap_or_default())).await;
                            continue;
                        };
                        // Confirm before the duplicate check: a re-send means the
                        // phone never saw the first confirmation.
                        let ack = serde_json::json!({ "type": "clip-ack", "id": clip.id });
                        let _ = write.send(WsMessage::text(ack.to_string())).await;
                        if !state.is_new_clip(&clip.id) { continue; }

                        let (sent_at, replayed) = (clip.sent_at, clip.replayed);
                        let is_image = clip.content_type.starts_with("image/");
                        let is_html  = clip.content_type == "text/html";
                        if is_image {
                            on_clip(InboundClip { origin: clip.origin, content_type: clip.content_type, text: String::new(), plain: String::new(), image_png: Some(plaintext), sent_at, replayed });
                        } else if is_html {
                            #[derive(serde::Deserialize)]
                            struct HtmlPayload { html: String, #[serde(default)] plain: String }
                            if let Ok(hp) = serde_json::from_slice::<HtmlPayload>(&plaintext) {
                                on_clip(InboundClip { origin: clip.origin, content_type: clip.content_type, text: hp.html, plain: hp.plain, image_png: None, sent_at, replayed });
                            }
                        } else if let Ok(t) = String::from_utf8(plaintext) {
                            on_clip(InboundClip { origin: clip.origin, content_type: clip.content_type, text: t, plain: String::new(), image_png: None, sent_at, replayed });
                        }
                    }

                    Ok(Inbound::ClipAck(ack)) => state.delivered(&device_id, &ack.id),

                    Ok(Inbound::FileStart(fs)) => {
                        file_buffers.insert(fs.transfer_id.clone(), FileBuffer { meta: fs, chunks: HashMap::new() });
                    }

                    Ok(Inbound::FileChunk(fc)) => {
                        if fc.chunk_index == 0 && !file_buffers.contains_key(&fc.transfer_id) {
                            continue; // FileStart never arrived — ignore
                        }
                        let total = fc.total_chunks;
                        let tid = fc.transfer_id.clone();

                        if let Ok(chunk_bytes) = key.open(&fc.payload) {
                            if let Some(buf) = file_buffers.get_mut(&tid) {
                                buf.chunks.insert(fc.chunk_index, chunk_bytes);

                                // All chunks received — reassemble and deliver
                                if buf.chunks.len() as u32 == total {
                                    let mut data: Vec<u8> = Vec::new();
                                    for i in 0..total {
                                        if let Some(c) = buf.chunks.get(&i) {
                                            data.extend_from_slice(c);
                                        } else {
                                            // Missing chunk — send ack with error
                                            let ack = FileAck { transfer_id: tid.clone(), ok: false, error: Some(format!("missing chunk {i}")) };
                                            write.send(file_frame("file-ack", &ack)?).await.map_err(|e| e.to_string())?;
                                            file_buffers.remove(&tid);
                                            break;
                                        }
                                    }
                                    if let Some(buf) = file_buffers.remove(&tid) {
                                        let ack = FileAck { transfer_id: tid.clone(), ok: true, error: None };
                                        write.send(file_frame("file-ack", &ack)?).await.map_err(|e| e.to_string())?;
                                        on_file(InboundFile {
                                            origin: hello.device_id.clone(),
                                            file_name: buf.meta.file_name,
                                            mime_type: buf.meta.mime_type,
                                            data,
                                        });
                                    }
                                }
                            }
                        }
                    }

                    Ok(Inbound::Ping) => {
                        let _ = write.send(WsMessage::text(r#"{"type":"ping"}"#)).await;
                    }
                    Ok(Inbound::Notification(n)) => {
                        on_notification(n);
                    }
                    Ok(Inbound::NotificationDismiss(_)) | Ok(Inbound::FileAck(_)) | Ok(Inbound::Unknown) => {
                        // FileAck from phone: transfer complete, nothing to do server-side
                        // NotificationDismiss from phone: shouldn't arrive here (PC sends these)
                    }
                    _ => continue,
                }
            }

            msg = outgoing.recv() => {
                let msg = match msg {
                    Ok(msg) => msg,
                    Err(broadcast::error::RecvError::Closed) => return Ok(()),
                    // Fell behind and missed some, but the outbox still has them.
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        for clip in state.queued_for(&device_id) {
                            send_clip(&mut write, &key, &clip, true).await?;
                        }
                        continue;
                    }
                };
                match msg {
                    OutgoingMessage::Clip(clip) => {
                        send_clip(&mut write, &key, &clip, false).await?;
                        if !acks_clips {
                            state.delivered(&device_id, &clip.id);
                        }
                    }

                    OutgoingMessage::Unpaired { device_id: removed } => {
                        if removed == device_id {
                            let err = ProtocolError::new("not_paired", "This phone was removed on your PC. Scan a new code to pair again.");
                            let _ = write.send(WsMessage::text(serde_json::to_string(&err).unwrap_or_default())).await;
                            let _ = write.close().await;
                            return Ok(());
                        }
                    }

                    OutgoingMessage::File(outfile) => {
                        let mut chunks: Vec<&[u8]> = outfile.data.chunks(MAX_FILE_CHUNK_BYTES).collect();
                        if chunks.is_empty() {
                            // The phone completes a file on its last chunk.
                            chunks.push(&[]);
                        }
                        let total = chunks.len() as u32;

                        // Send file-start
                        let start = FileStart {
                            transfer_id: outfile.transfer_id.clone(),
                            file_name: outfile.file_name.clone(),
                            file_size: outfile.data.len() as u64,
                            mime_type: outfile.mime_type.clone(),
                            total_chunks: total,
                        };
                        if write.send(file_frame("file-start", &start)?).await.is_err() {
                            return Ok(());
                        }

                        // Send each chunk
                        for (i, chunk) in chunks.iter().enumerate() {
                            let Ok(payload) = key.seal(chunk) else { continue };
                            let fc = FileChunk {
                                transfer_id: outfile.transfer_id.clone(),
                                chunk_index: i as u32,
                                total_chunks: total,
                                payload,
                            };
                            if write.send(file_frame("file-chunk", &fc)?).await.is_err() {
                                return Ok(());
                            }
                        }
                        // Nothing was read during that, which is not silence.
                        last_inbound = Instant::now();
                    }
                    OutgoingMessage::NotificationDismiss { key } => {
                        let frame = serde_json::json!({
                            "type": "notification-dismiss",
                            "key": key,
                        });
                        if write.send(WsMessage::text(frame.to_string())).await.is_err() {
                            return Ok(());
                        }
                    }
                }
            }
        }
    }
}

pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

#[cfg(test)]
mod tests {
    use super::*;

    const PHONE: &str = "android-1";

    fn state_with_phone(name: &str) -> (ServerState, PathBuf) {
        let dir = std::env::temp_dir().join(format!("cliplink-test-{name}-{}", std::process::id()));
        let mut settings = Settings::default();
        settings.remember(phone("Pixel"));
        let state = ServerState::new(settings, dir.clone(), Arc::new(Vec::new));
        (state, dir)
    }

    fn phone(name: &str) -> PairedDevice {
        PairedDevice {
            device_id: PHONE.into(),
            device_name: name.into(),
            public_key: "key".into(),
            paired_at: 1,
            last_host: None,
            last_seen: None,
        }
    }

    fn clip(id: &str, text: &str) -> OutgoingClip {
        OutgoingClip {
            id: id.into(),
            origin: "win-1".into(),
            content_type: "text/plain".into(),
            text: text.into(),
            image_png: None,
            sent_at: 1,
        }
    }

    #[test]
    fn clips_wait_for_an_absent_phone_until_confirmed() {
        let (state, _) = state_with_phone("outbox");
        assert!(state.publish_clip(clip("a", "one")));
        assert!(state.publish_clip(clip("b", "two")));
        let ids = |s: &ServerState| -> Vec<String> {
            s.queued_for(PHONE).into_iter().map(|c| c.id).collect()
        };
        assert_eq!(ids(&state), ["a", "b"]);
        state.delivered(PHONE, "a");
        assert_eq!(ids(&state), ["b"]);
        state.forget_device(PHONE);
        assert!(state.sync_status().pending.is_empty());
    }

    #[test]
    fn outbox_is_bounded_and_keeps_the_newest() {
        let mut queue = VecDeque::new();
        for i in 0..MAX_OUTBOX_CLIPS + 5 {
            enqueue(&mut queue, clip(&i.to_string(), "x"));
        }
        assert_eq!(queue.len(), MAX_OUTBOX_CLIPS);
        assert_eq!(queue.front().unwrap().id, "5");
    }

    #[test]
    fn oversized_text_is_reported_not_queued() {
        let (state, _) = state_with_phone("large");
        let big = "x".repeat(MAX_TEXT_PAYLOAD_BYTES + 1);
        assert!(!state.publish_clip(clip("a", &big)));
        assert!(state.queued_for(PHONE).is_empty());
    }

    #[test]
    fn a_resent_clip_is_applied_once() {
        let (state, _) = state_with_phone("dupes");
        assert!(state.is_new_clip("a"));
        assert!(!state.is_new_clip("a"));
    }

    #[test]
    fn reconnecting_keeps_the_name_the_user_chose() {
        let (state, dir) = state_with_phone("rename");
        let device = state.remember_device(phone("SM-G991B"));
        assert_eq!(device.device_name, "Pixel");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn file_frames_carry_their_type() {
        let ack = FileAck {
            transfer_id: "t".into(),
            ok: true,
            error: None,
        };
        let frame = file_frame("file-ack", &ack).unwrap();
        let text = frame.to_text().unwrap();
        assert!(matches!(
            serde_json::from_str::<Inbound>(text),
            Ok(Inbound::FileAck(_))
        ));
    }
}
