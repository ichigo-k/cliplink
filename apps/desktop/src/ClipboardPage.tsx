import { useMemo, useState } from 'react';
import { AlignLeft, Check, Clock, Copy, Laptop, Link2, Pin, PinOff, Search, Smartphone, Trash2 } from 'lucide-react';
import { oneLine, timeAgo, type ClipEntry } from './types';

const FILTERS = [
  { id: 'all', label: 'All' },
  { id: 'text', label: 'Text' },
  { id: 'links', label: 'Links' },
  { id: 'images', label: 'Images' },
] as const;

type Filter = (typeof FILTERS)[number]['id'];

function kindOf(entry: ClipEntry): Exclude<Filter, 'all'> {
  if (entry.imageDataUrl) return 'images';
  return /^https?:\/\/\S+$/.test(entry.text.trim()) ? 'links' : 'text';
}

type Props = {
  history: ClipEntry[];
  thisDevice: string;
  pending: Set<string>;
  tooLarge: Set<string>;
  copiedId: string;
  shortcut: string[];
  onCopy: (entry: ClipEntry) => void;
  onPin: (entry: ClipEntry) => void;
  onDelete: (entry: ClipEntry) => void;
};

export default function ClipboardPage(props: Props) {
  const { history, thisDevice, pending, tooLarge, copiedId, shortcut } = props;
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<Filter>('all');

  const results = useMemo(() => {
    const q = query.trim().toLowerCase();
    return history.filter(c =>
      (filter === 'all' || kindOf(c) === filter) && (!q || c.text.toLowerCase().includes(q)));
  }, [history, query, filter]);

  return (
    <section className="page">
      <header className="page-head">
        <h1>Clipboard</h1>
        <p>
          Click an item to copy it on every device. Press{' '}
          {shortcut.map(k => <kbd key={k}>{k}</kbd>)} in any app to paste from here.
        </p>
      </header>

      {history.length === 0 ? (
        <div className="empty">
          <p>Copy something on this PC or your phone and it will appear here.</p>
        </div>
      ) : (
        <>
          <div className="clip-tools">
            <label className="search">
              <Search size={14} aria-hidden="true" />
              <input
                type="search"
                value={query}
                onChange={e => setQuery(e.target.value)}
                placeholder="Search"
                aria-label="Search clipboard history"
                spellCheck={false}
              />
            </label>
            <div className="seg" role="group" aria-label="Show">
              {FILTERS.map(f => (
                <button
                  key={f.id}
                  className={`seg-item ${filter === f.id ? 'on' : ''}`}
                  aria-pressed={filter === f.id}
                  onClick={() => setFilter(f.id)}
                >
                  {f.label}
                </button>
              ))}
            </div>
          </div>

          {results.length === 0 ? (
            <div className="empty">
              <p>Nothing matches.</p>
              <button className="btn" onClick={() => { setQuery(''); setFilter('all'); }}>
                Show everything
              </button>
            </div>
          ) : (
            <ul className="rows-list">
              {results.map(entry => (
                <li key={entry.id} className="row">
                  <button className="row-main" onClick={() => props.onCopy(entry)} title={entry.text.slice(0, 500)}>
                    {entry.imageDataUrl
                      ? <img className="row-thumb" src={entry.imageDataUrl} alt="" />
                      : (
                        <span className="disc" aria-hidden="true">
                          {kindOf(entry) === 'links' ? <Link2 size={18} /> : <AlignLeft size={18} />}
                        </span>
                      )}
                    <span className="row-body">
                      <span className="row-text">
                        {entry.imageDataUrl ? 'Image' : oneLine(entry.text, 160)}
                      </span>
                      <span className="row-meta">
                        {entry.origin === thisDevice
                          ? <Laptop size={12} aria-hidden="true" />
                          : <Smartphone size={12} aria-hidden="true" />}
                        <span>{entry.origin === thisDevice ? 'This PC' : entry.deviceName}</span>
                        <span>{timeAgo(entry.receivedAt)}</span>
                        {entry.pinned && <span><Pin size={12} aria-hidden="true" /> Pinned</span>}
                        {pending.has(entry.id) && (
                          <span className="is-waiting"><Clock size={12} aria-hidden="true" /> Waiting for phone</span>
                        )}
                        {tooLarge.has(entry.id) && <span className="is-waiting">Too large to sync</span>}
                      </span>
                    </span>
                    <span className={`row-hint ${copiedId === entry.id ? 'done' : ''}`}>
                      {copiedId === entry.id
                        ? <><Check size={14} /> Copied</>
                        : <Copy size={14} aria-label="Copy" />}
                    </span>
                  </button>
                  <span className="row-actions">
                    <button
                      className="icon-btn"
                      onClick={() => props.onPin(entry)}
                      title={entry.pinned ? 'Unpin' : 'Pin to top'}
                      aria-label={entry.pinned ? 'Unpin' : 'Pin to top'}
                    >
                      {entry.pinned ? <PinOff size={14} /> : <Pin size={14} />}
                    </button>
                    <button
                      className="icon-btn danger"
                      onClick={() => props.onDelete(entry)}
                      title="Delete"
                      aria-label="Delete"
                    >
                      <Trash2 size={14} />
                    </button>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}
