import { useState, useEffect, useRef, useMemo } from 'react';
import {
  Printer, RefreshCw, Link2, Unlink, Loader2, AlertCircle, Search,
  X, Check, CreditCard, Pencil, Eraser, Save, TriangleAlert, Plus,
  ArrowDownToLine, ArrowUpFromLine, Monitor, Info
} from 'lucide-react';
import { toast } from 'sonner';

const POLL_MS = 5000;
const COMMON_MATERIALS = ['PLA', 'PETG', 'ABS', 'ASA', 'TPU', 'PC', 'PA', 'PVA', 'HIPS'];

function remainingPercent(spool) {
  if (!spool) return null;
  const used = parseFloat(spool.usedPercentage);
  return Number.isFinite(used) ? Math.max(0, Math.round(100 - used)) : null;
}

function remainingGrams(spool) {
  if (!spool) return null;
  const net = parseFloat(spool.netWeight);
  if (!Number.isFinite(net) || net <= 0) return null;
  const used = parseFloat(spool.usedWeight);
  if (Number.isFinite(used)) return Math.max(0, Math.round(net - used));
  const pct = remainingPercent(spool);
  return pct != null ? Math.round((pct / 100) * net) : null;
}

export default function PrinterPage({ spools = [], printerUrl = '', onSavePrinterUrl, onSpoolsChanged }) {
  const [state, setState] = useState({ configured: !!printerUrl, reachable: false, lanes: [] });
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [busyLane, setBusyLane] = useState(null);
  const [refreshingAll, setRefreshingAll] = useState(false);
  const [urlDraft, setUrlDraft] = useState(printerUrl);
  const [savingUrl, setSavingUrl] = useState(false);
  const [picker, setPicker] = useState(null);   // { lane }
  const [editor, setEditor] = useState(null);   // { lane, vendor, material, subType, colour }
  const [creator, setCreator] = useState(null); // { lane, name, brand, material, subType, colour, netWeight, ... }
  const [creating, setCreating] = useState(false);
  const [feeding, setFeeding] = useState(null); // { lane, mode }
  const [showScreen, setShowScreen] = useState(false);
  const pollRef = useRef(null);

  useEffect(() => { setUrlDraft(printerUrl); }, [printerUrl]);

  useEffect(() => {
    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        if (picker) setPicker(null);
        else if (creator && !creating) setCreator(null);
        else if (editor) setEditor(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [picker, creator, creating, editor]);

  useEffect(() => {
    loadLanes(true);
    pollRef.current = setInterval(() => loadLanes(false), POLL_MS);
    return () => clearInterval(pollRef.current);
  }, [printerUrl]);

  async function loadLanes(showSpinner) {
    if (showSpinner) setLoading(true);
    try {
      const res = await fetch('/api/printer/lanes');
      const data = await res.json();
      setState(data);
      setError(res.ok ? '' : (data.error || 'Could not read the printer'));
    } catch (e) {
      setError(e.message);
    } finally {
      if (showSpinner) setLoading(false);
    }
  }

  async function laneAction(lane, path, body, successMsg) {
    setBusyLane(lane.lane);
    try {
      const res = await fetch(`/api/printer/lane/${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channel: lane.channel, ...body })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Printer rejected the command');
      if (successMsg) toast.success(successMsg);
      setTimeout(() => loadLanes(false), 600);
      return true;
    } catch (e) {
      toast.error(e.message);
      return false;
    } finally {
      setBusyLane(null);
    }
  }

  async function linkSpool(lane, spool, { silent = false } = {}) {
    const ok = await laneAction(
      lane, 'spool',
      {
        spoolmanId: spool.spoolmanId,
        cardUid: lane.cardUid || undefined,
        cardType: lane.cardType || undefined
      },
      silent ? null : `Extruder ${lane.extruder} linked to ${spool.name || `#${spool.spoolmanId}`}.`
    );
    if (ok) {
      setPicker(null);
      if (lane.cardUid && onSpoolsChanged) onSpoolsChanged();
    }
    return ok;
  }

  async function unlinkLane(lane) {
    await laneAction(lane, 'spool', { spoolmanId: 0 }, `Extruder ${lane.extruder} unlinked.`);
  }

  async function feedLane(lane, mode) {
    setFeeding({ lane: lane.lane, mode });
    try {
      const res = await fetch(`/api/printer/lane/${mode}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channel: lane.channel })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Printer rejected the command');
      toast.success(mode === 'load'
        ? `Extruder ${lane.extruder} loaded.`
        : `Extruder ${lane.extruder} unloaded.`);
    } catch (e) {
      toast.error(e.message);
    } finally {
      setFeeding(null);
      loadLanes(false);
    }
  }

  async function refreshLane(lane) {
    await laneAction(lane, 'refresh', {}, `Re-reading extruder ${lane.extruder}…`);
  }

  async function resetLane(lane) {
    await laneAction(lane, 'reset', {}, `Extruder ${lane.extruder} cleared.`);
  }

  async function refreshAll() {
    setRefreshingAll(true);
    try {
      const res = await fetch('/api/printer/lane/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ all: true })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Printer rejected the command');
      toast.success('Reading all spool tags…');
      setTimeout(() => loadLanes(false), 1200);
    } catch (e) {
      toast.error(e.message);
    } finally {
      setRefreshingAll(false);
    }
  }

  async function createSpoolFromLane(form) {
    const lane = form.lane;
    setCreating(true);
    try {
      const res = await fetch('/api/spools', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: form.name.trim() || [form.brand, form.material, form.subType].filter(Boolean).join(' ') || 'New Spool',
          brand: form.brand.trim() || 'Generic',
          type: form.material,
          colourHex: form.colour,
          netWeight: parseFloat(form.netWeight) > 0 ? parseFloat(form.netWeight) : 1000,
          ...(form.minTemp ? { minTemp: form.minTemp } : {}),
          ...(form.maxTemp ? { maxTemp: form.maxTemp } : {}),
          ...(form.bedTemp ? { bedMinTemp: form.bedTemp, bedMaxTemp: form.bedTemp } : {}),
          notes: form.subType ? `${form.subType} — added from extruder ${lane.extruder}` : ''
        })
      });
      const spool = await res.json();
      if (!res.ok) throw new Error(spool.error || 'Could not create the spool');
      setCreator(null);
      if (onSpoolsChanged) onSpoolsChanged();
      const linked = await linkSpool(lane, spool, { silent: true });
      if (linked) {
        toast.success(`${spool.name} added and linked to extruder ${lane.extruder}.`);
      } else {
        toast.warning(`${spool.name} added, but linking to extruder ${lane.extruder} failed.`);
      }
      return linked;
    } catch (e) {
      toast.error(e.message);
      return false;
    } finally {
      setCreating(false);
    }
  }

  function openCreator(lane) {
    const subType = lane.subType || '';
    setCreator({
      lane,
      name: [lane.vendor, lane.material, subType].filter(Boolean).join(' '),
      brand: lane.vendor || '',
      material: lane.material || 'PLA',
      subType,
      colour: `#${String(lane.colorHex || '7F8C8D').replace(/^#/, '')}`,
      netWeight: '1000',
      minTemp: lane.rfid?.minTemp || '',
      maxTemp: lane.rfid?.maxTemp || '',
      bedTemp: lane.rfid?.bedTemp || ''
    });
  }

  async function applyFilament(form) {
    const lane = form.lane;
    const ok = await laneAction(lane, 'filament', {
      vendor: form.vendor,
      material: form.material,
      subType: form.subType,
      colours: [form.colour]
    }, `Extruder ${lane.extruder} filament set.`);
    if (ok) setEditor(null);
  }

  async function savePrinterUrl() {
    setSavingUrl(true);
    try {
      await onSavePrinterUrl(urlDraft.trim());
      toast.success('Printer address saved.');
      setTimeout(() => loadLanes(true), 300);
    } catch (e) {
      toast.error(e.message || 'Could not save the printer address.');
    } finally {
      setSavingUrl(false);
    }
  }

  const lanes = state.lanes || [];
  const linkedCount = lanes.filter(l => l.currentSpoolId > 0).length;
  const loadedCount = lanes.filter(l => !l.empty).length;

  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '1rem', flexWrap: 'wrap', marginBottom: '1rem' }}>
        <div>
          <h1 style={{ fontSize: '1.6rem', fontWeight: '700', letterSpacing: '-0.02em', marginBottom: '0.25rem', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            <Printer size={22} /> Printer
          </h1>
          <p style={{ fontSize: '0.85rem', color: 'var(--md-sys-color-outline)', margin: 0 }}>
            {state.configured
              ? (state.reachable
                ? `${loadedCount} lane${loadedCount === 1 ? '' : 's'} loaded · ${linkedCount} linked`
                : 'Printer offline')
              : 'No printer configured'}
          </p>
        </div>
        <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', flexWrap: 'wrap' }}>
          <StatusDot ok={state.reachable} label={state.reachable ? 'Connected' : 'Offline'} />
          <button
            className="btn btn-secondary"
            onClick={() => setShowScreen(v => !v)}
            disabled={!state.configured}
            title="Printer touchscreen"
            style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}
          >
            <Monitor size={16} /> {showScreen ? 'Hide screen' : 'Screen'}
          </button>
          <button className="btn btn-secondary" onClick={() => loadLanes(true)} disabled={loading} style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
            <RefreshCw size={16} className={loading ? 'spin' : undefined} /> Reload
          </button>
          <button className="btn btn-primary" onClick={refreshAll} disabled={!state.reachable || refreshingAll} style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
            {refreshingAll ? <Loader2 size={16} className="spin" /> : <CreditCard size={16} />} Read tags
          </button>
        </div>
      </div>

      {/* Printer address */}
      <section className="controls-bar" style={{ display: 'flex', gap: '0.75rem', alignItems: 'flex-end', flexWrap: 'wrap', marginBottom: '1rem' }}>
        <div style={{ flex: 1, minWidth: '220px' }}>
          <label className="form-label" style={{ fontSize: '0.75rem' }}>Moonraker URL</label>
          <input
            type="text"
            className="form-input"
            placeholder="http://10.0.1.51 or http://10.0.1.51:7125"
            value={urlDraft}
            onChange={e => setUrlDraft(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') savePrinterUrl(); }}
            style={{ fontFamily: 'monospace', fontSize: '0.8rem' }}
          />
        </div>
        <button
          className="btn btn-secondary"
          onClick={savePrinterUrl}
          disabled={savingUrl || urlDraft.trim() === (printerUrl || '').trim()}
          style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}
        >
          {savingUrl ? <Loader2 size={16} className="spin" /> : <Save size={16} />} Save
        </button>
      </section>

      {error && state.configured && (
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: '0.5rem', padding: '0.75rem 1rem', borderRadius: 'var(--md-shape-corner-medium)', border: '1px solid var(--md-sys-color-error)', color: 'var(--md-sys-color-error)', fontSize: '0.85rem', marginBottom: '1rem' }}>
          <AlertCircle size={16} style={{ flexShrink: 0, marginTop: '0.1rem' }} />
          <div>{error}</div>
        </div>
      )}

      {loading && lanes.length === 0 && (
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '0.5rem', padding: '3rem', color: 'var(--md-sys-color-outline)' }}>
          <Loader2 size={18} className="spin" /> Reading printer…
        </div>
      )}

      {!loading && !state.configured && (
        <div style={{ padding: '2.5rem', textAlign: 'center', color: 'var(--md-sys-color-outline)', fontSize: '0.9rem' }}>
          Enter your Moonraker URL above to view printer lanes.
        </div>
      )}

      {showScreen && state.configured && <PrinterScreen onClose={() => setShowScreen(false)} />}

      {state.feedBlocked && lanes.length > 0 && (
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.78rem', color: 'var(--md-sys-color-outline)', marginBottom: '0.75rem' }}>
          <Info size={14} style={{ flexShrink: 0 }} /> {state.feedBlocked}
        </div>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(310px, 100%), 1fr))', gap: '1rem' }}>
        {lanes.map(lane => (
          <LaneCard
            key={lane.lane}
            lane={lane}
            busy={busyLane === lane.lane}
            feedingMode={feeding?.lane === lane.lane ? feeding.mode : null}
            feedBlocked={state.feedBlocked || (feeding ? 'Another lane is busy.' : null)}
            isActive={state.activeExtruder === lane.channel}
            onLoad={() => feedLane(lane, 'load')}
            onUnload={() => feedLane(lane, 'unload')}
            onPick={() => setPicker({ lane })}
            onNew={() => openCreator(lane)}
            onUnlink={() => unlinkLane(lane)}
            onRefresh={() => refreshLane(lane)}
            onReset={() => resetLane(lane)}
            onEdit={() => setEditor({
              lane,
              vendor: lane.printer.vendor || lane.rfid?.vendor || '',
              material: lane.printer.material || lane.rfid?.material || 'PLA',
              subType: lane.printer.subType || '',
              colour: `#${lane.colorHex || 'FFFFFF'}`
            })}
          />
        ))}
      </div>

      {creator && (
        <NewSpoolFromLane
          value={creator}
          spools={spools}
          busy={creating}
          onChange={setCreator}
          onClose={() => !creating && setCreator(null)}
          onCreate={() => createSpoolFromLane(creator)}
        />
      )}

      {picker && (
        <SpoolPicker
          lane={picker.lane}
          spools={spools}
          onClose={() => setPicker(null)}
          onSelect={spool => linkSpool(picker.lane, spool)}
        />
      )}

      {editor && (
        <FilamentEditor
          value={editor}
          spools={spools}
          onChange={setEditor}
          onClose={() => setEditor(null)}
          onApply={() => applyFilament(editor)}
        />
      )}
    </div>
  );
}

function StatusDot({ ok, label }) {
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem', fontSize: '0.75rem', color: 'var(--md-sys-color-outline)' }}>
      <span style={{
        width: '8px', height: '8px', borderRadius: '50%',
        backgroundColor: ok ? 'var(--md-sys-color-primary)' : 'var(--md-sys-color-error)'
      }} />
      {label}
    </span>
  );
}

function Badge({ children, tone = 'outline', title }) {
  const colour = tone === 'primary' ? 'var(--md-sys-color-primary)'
    : tone === 'error' ? 'var(--md-sys-color-error)'
      : 'var(--md-sys-color-outline)';
  return (
    <span title={title} style={{
      display: 'inline-flex', alignItems: 'center', gap: '0.2rem',
      fontSize: '0.62rem', padding: '0.1rem 0.4rem', borderRadius: '999px',
      border: `1px solid ${colour}`, color: colour, whiteSpace: 'nowrap'
    }}>{children}</span>
  );
}

function LaneCard({
  lane, busy, feedingMode, feedBlocked, isActive,
  onLoad, onUnload, onPick, onNew, onUnlink, onRefresh, onReset, onEdit
}) {
  const spool = lane.currentSpool;
  const remaining = remainingPercent(spool);
  const grams = remainingGrams(spool);
  const swatches = lane.colours?.length ? lane.colours : [lane.colorHex || 'FFFFFF'];
  const btn = { fontSize: '0.75rem', padding: '0.35rem 0.7rem', display: 'flex', alignItems: 'center', gap: '0.3rem' };

  return (
    <div style={{
      padding: '1rem',
      borderRadius: 'var(--md-shape-corner-large)',
      border: '1px solid var(--md-sys-color-outline-variant)',
      backgroundColor: 'var(--md-sys-color-surface-container-high)',
      opacity: lane.empty ? 0.65 : 1,
      position: 'relative'
    }}>
      {(busy || feedingMode) && (
        <div style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '0.5rem', textAlign: 'center', padding: '1rem', backgroundColor: 'var(--md-sys-color-surface-container-high)', opacity: 0.92, borderRadius: 'var(--md-shape-corner-large)', zIndex: 2 }}>
          <Loader2 size={20} className="spin" />
          {feedingMode && (
            <div style={{ fontSize: '0.78rem', color: 'var(--md-sys-color-outline)' }}>
              {feedingMode === 'load' ? 'Loading…' : 'Unloading…'}
            </div>
          )}
        </div>
      )}

      <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
        <div style={{ display: 'flex', flexShrink: 0 }}>
          {swatches.slice(0, 3).map((c, i) => (
            <div key={i} style={{
              width: '34px', height: '34px', borderRadius: '8px',
              backgroundColor: `#${c}`,
              border: '1px solid var(--md-sys-color-outline-variant)',
              marginLeft: i ? '-10px' : 0
            }} title={`#${c}`} />
          ))}
        </div>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontWeight: '700', fontSize: '0.95rem' }}>Extruder {lane.extruder}</div>
          <div style={{ fontSize: '0.8rem', color: 'var(--md-sys-color-outline)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {[lane.vendor, lane.material, lane.subType].filter(Boolean).join(' ') || 'No filament'}
          </div>
        </div>
      </div>

      <div style={{ display: 'flex', gap: '0.3rem', flexWrap: 'wrap', marginTop: '0.6rem' }}>
        {isActive && <Badge tone="primary" title="Active extruder">in use</Badge>}
        {lane.official && <Badge tone="primary">official</Badge>}
        {lane.cardUid && <Badge><CreditCard size={9} /> {lane.cardType || 'RFID'}</Badge>}
        {lane.currentSpoolId > 0 && <Badge tone="primary">spool #{lane.currentSpoolId}</Badge>}
        {lane.tagEmpty && <Badge>blank tag</Badge>}
        {lane.tagMalformed && <Badge tone="error">unreadable tag</Badge>}
        {lane.mismatch && (
          <Badge tone="error" title="Tag disagrees with printer lane config">
            <TriangleAlert size={9} /> mismatch
          </Badge>
        )}
      </div>

      <dl style={{ margin: '0.75rem 0 0', display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '0.25rem 0.75rem', fontSize: '0.75rem' }}>
        <dt style={{ color: 'var(--md-sys-color-outline)' }}>Card UID</dt>
        <dd style={{ margin: 0, fontFamily: 'monospace', fontSize: '0.7rem', wordBreak: 'break-all' }}>
          {lane.cardUid || '—'}
        </dd>
        <dt style={{ color: 'var(--md-sys-color-outline)' }}>Spool</dt>
        <dd style={{ margin: 0 }}>
          {spool
            ? `${spool.brand || ''} ${spool.name || ''}`.trim() || `#${spool.spoolmanId}`
            : (lane.currentSpoolId > 0 ? `#${lane.currentSpoolId} (not in inventory)` : 'None')}
          {remaining != null && (
            <span style={{ color: 'var(--md-sys-color-outline)' }}>
              {' · '}{grams != null ? `${grams}g (${remaining}%)` : `${remaining}%`}
            </span>
          )}
        </dd>
        {!!lane.rfid?.material && (
          <>
            <dt style={{ color: 'var(--md-sys-color-outline)' }}>Tag</dt>
            <dd style={{ margin: 0 }}>
              {[lane.rfid.vendor, lane.rfid.material, lane.rfid.subType].filter(Boolean).join(' ')}
              {lane.rfid.colorHex ? ` · #${lane.rfid.colorHex}` : ''}
            </dd>
          </>
        )}
      </dl>

      {lane.suggestedSpoolId != null && lane.currentSpoolId !== lane.suggestedSpoolId && (
        <div style={{ fontSize: '0.72rem', color: 'var(--md-sys-color-primary)', marginTop: '0.5rem' }}>
          Suggested: #{lane.suggestedSpoolId}
          {lane.matchedBy === 'card' ? ' (known tag)' : ` (${lane.matchedBy})`}
        </div>
      )}

      <div style={{ marginTop: '0.85rem', paddingTop: '0.75rem', borderTop: '1px solid var(--md-sys-color-outline-variant)', display: 'grid', gap: '0.5rem' }}>
        <div style={{ display: 'flex', gap: '0.35rem', flexWrap: 'wrap' }}>
          <button
            className="btn btn-primary"
            onClick={onLoad}
            disabled={!!feedBlocked}
            title={feedBlocked || 'Load filament into nozzle'}
            style={btn}
          >
            <ArrowDownToLine size={13} /> Load
          </button>
          <button
            className="btn btn-secondary"
            onClick={onUnload}
            disabled={!!feedBlocked}
            title={feedBlocked || 'Unload filament from nozzle'}
            style={btn}
          >
            <ArrowUpFromLine size={13} /> Unload
          </button>
          <button className="btn btn-secondary" onClick={onPick} title="Link inventory spool" style={btn}>
            <Link2 size={13} /> {lane.currentSpoolId > 0 ? 'Change spool' : 'Link spool'}
          </button>
          {(lane.cardUid || lane.vendor || lane.material) && lane.matchedBy !== 'card' && (
            <button className="btn btn-secondary" onClick={onNew} title="Add and link new spool" style={btn}>
              <Plus size={13} /> New spool
            </button>
          )}
          {lane.currentSpoolId > 0 && (
            <button className="btn btn-secondary" onClick={onUnlink} title="Unlink spool" style={btn}>
              <Unlink size={13} /> Unlink
            </button>
          )}
        </div>
        <div style={{ display: 'flex', gap: '0.35rem', flexWrap: 'wrap' }}>
          <button className="btn btn-secondary" onClick={onRefresh} title="Re-read RFID tag" style={btn}>
            <RefreshCw size={13} /> Re-read tag
          </button>
          <button className="btn btn-secondary" onClick={onEdit} title="Override lane filament" style={btn}>
            <Pencil size={13} /> Set filament
          </button>
          <button className="btn btn-secondary" onClick={onReset} title="Clear lane detection" style={btn}>
            <Eraser size={13} /> Clear
          </button>
        </div>
      </div>
    </div>
  );
}

function PrinterScreen({ onClose }) {
  const imgRef = useRef(null);
  const [status, setStatus] = useState('loading'); // loading | live | unavailable
  const [error, setError] = useState('');
  const [retrySeq, setRetrySeq] = useState(0);
  const dragRef = useRef(false);
  const etagRef = useRef('');
  const inFlightRef = useRef(false);
  const urlRef = useRef('');
  const lastMoveRef = useRef(0);

  useEffect(() => {
    let stopped = false;
    let timer = null;

    async function tick() {
      if (stopped) return;
      if (inFlightRef.current || document.hidden) {
        timer = setTimeout(tick, 400);
        return;
      }
      inFlightRef.current = true;
      let nextDelay = 250;
      try {
        const headers = etagRef.current ? { 'If-None-Match': etagRef.current } : {};
        const res = await fetch(`/api/printer/screen/snapshot?ts=${Date.now()}`, { headers });
        if (res.status === 304) {
          setStatus('live');
        } else if (res.ok) {
          const tag = res.headers.get('ETag');
          if (tag) etagRef.current = tag;
          const url = URL.createObjectURL(await res.blob());
          if (imgRef.current) imgRef.current.src = url;
          if (urlRef.current) URL.revokeObjectURL(urlRef.current);
          urlRef.current = url;
          setStatus('live');
          setError('');
        } else {
          const data = await res.json().catch(() => ({}));
          setStatus('unavailable');
          setError(res.status === 404
            ? 'Screen mirror disabled on printer.'
            : (data.error || 'Screen unavailable.'));
          nextDelay = 5000;
        }
      } catch (e) {
        setStatus('unavailable');
        setError(e.message);
        nextDelay = 5000;
      } finally {
        inFlightRef.current = false;
        if (!stopped) timer = setTimeout(tick, nextDelay);
      }
    }

    setStatus('loading');
    tick();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      if (urlRef.current) URL.revokeObjectURL(urlRef.current);
    };
  }, [retrySeq]);

  function imageCoords(clientX, clientY) {
    const img = imgRef.current;
    if (!img) return null;
    const rect = img.getBoundingClientRect();
    if (!rect.width || !rect.height || !img.naturalWidth) return null;
    return {
      x: Math.round((clientX - rect.left) * (img.naturalWidth / rect.width)),
      y: Math.round((clientY - rect.top) * (img.naturalHeight / rect.height))
    };
  }

  function sendTouch(action, clientX, clientY) {
    const c = imageCoords(clientX, clientY);
    if (!c || c.x < 0 || c.y < 0) return;
    fetch(`/api/printer/screen/touch?a=${action}&x=${c.x}&y=${c.y}`, { method: 'POST' })
      .catch(() => {});
  }

  return (
    <section
      data-no-swipe="true"
      style={{
        marginBottom: '1rem', padding: '0.75rem',
        border: '1px solid var(--md-sys-color-outline-variant)',
        borderRadius: 'var(--md-shape-corner-large)',
        backgroundColor: 'var(--md-sys-color-surface-container-high)'
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginBottom: '0.6rem' }}>
        <Monitor size={16} />
        <strong style={{ fontSize: '0.85rem' }}>Printer screen</strong>
        <span style={{ fontSize: '0.72rem', color: 'var(--md-sys-color-outline)' }}>
          {status === 'live' ? 'Live' : status === 'loading' ? 'Connecting…' : 'Unavailable'}
        </span>
        <div style={{ marginLeft: 'auto', display: 'flex', gap: '0.4rem' }}>
          {status === 'unavailable' && (
            <button className="btn btn-secondary" onClick={() => setRetrySeq(n => n + 1)} style={{ fontSize: '0.72rem', padding: '0.25rem 0.6rem' }}>
              <RefreshCw size={13} /> Retry
            </button>
          )}
          <button className="btn btn-secondary" onClick={onClose} style={{ fontSize: '0.72rem', padding: '0.25rem 0.6rem' }}>
            <X size={13} /> Hide
          </button>
        </div>
      </div>

      {status === 'unavailable' && (
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: '0.5rem', fontSize: '0.78rem', color: 'var(--md-sys-color-error)', padding: '0.5rem 0' }}>
          <AlertCircle size={15} style={{ flexShrink: 0, marginTop: '0.1rem' }} />
          <div>{error}</div>
        </div>
      )}

      <div style={{ display: status === 'unavailable' ? 'none' : 'flex', justifyContent: 'center', backgroundColor: '#1a1a1a', borderRadius: 'var(--md-shape-corner-medium)', overflow: 'hidden' }}>
        <img
          ref={imgRef}
          alt="Printer touchscreen"
          draggable={false}
          style={{ maxWidth: '100%', maxHeight: '60vh', cursor: 'crosshair', touchAction: 'none', display: 'block' }}
          onPointerDown={e => {
            e.preventDefault();
            e.currentTarget.setPointerCapture?.(e.pointerId);
            dragRef.current = true;
            lastMoveRef.current = 0;
            sendTouch('down', e.clientX, e.clientY);
          }}
          onPointerMove={e => {
            if (!dragRef.current) return;
            const now = Date.now();
            if (now - lastMoveRef.current < 60) return;
            lastMoveRef.current = now;
            sendTouch('move', e.clientX, e.clientY);
          }}
          onPointerUp={e => {
            if (!dragRef.current) return;
            dragRef.current = false;
            sendTouch('up', e.clientX, e.clientY);
          }}
          onPointerCancel={() => { dragRef.current = false; }}
        />
      </div>
    </section>
  );
}

function SpoolPicker({ lane, spools, onClose, onSelect }) {
  const [query, setQuery] = useState('');

  const ordered = useMemo(() => {
    const byId = new Map(spools.map(s => [s.spoolmanId, s]));
    const ranked = (lane.candidates || [])
      .map(c => byId.get(c.spoolmanId))
      .filter(Boolean);
    const seen = new Set(ranked.map(s => s.spoolmanId));
    return ranked.concat(spools.filter(s => !seen.has(s.spoolmanId)));
  }, [lane, spools]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return ordered;
    return ordered.filter(s =>
      [s.name, s.brand, s.type, String(s.spoolmanId)]
        .filter(Boolean)
        .some(v => String(v).toLowerCase().includes(q)));
  }, [ordered, query]);

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-content" style={{ maxWidth: '560px' }} onClick={e => e.stopPropagation()}>
        <div className="modal-header">
          <h2 style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            <Link2 size={20} /> Pick spool — Extruder {lane.extruder}
          </h2>
          <button className="modal-close" onClick={onClose}><X size={20} /></button>
        </div>
        <div className="modal-body" style={{ padding: '0.5rem 0' }}>
          <div className="search-container" style={{ marginBottom: '0.75rem' }}>
            <Search className="search-icon" size={16} />
            <input
              className="search-input"
              placeholder="Search inventory…"
              value={query}
              onChange={e => setQuery(e.target.value)}
              autoFocus
            />
          </div>
          <div style={{ maxHeight: '55vh', overflowY: 'auto' }}>
            {filtered.length === 0 && (
              <div style={{ padding: '1.5rem', textAlign: 'center', color: 'var(--md-sys-color-outline)', fontSize: '0.85rem' }}>
                No spools match.
              </div>
            )}
            {filtered.map(s => {
              const candidate = (lane.candidates || []).find(c => c.spoolmanId === s.spoolmanId);
              const isCurrent = s.spoolmanId === lane.currentSpoolId;
              const grams = remainingGrams(s);
              const pct = remainingPercent(s);
              return (
                <button
                  key={s.spoolmanId}
                  type="button"
                  onClick={() => onSelect(s)}
                  style={{
                    width: '100%', display: 'flex', alignItems: 'center', gap: '0.7rem',
                    padding: '0.55rem 0.7rem', marginBottom: '0.35rem', textAlign: 'left',
                    borderRadius: 'var(--md-shape-corner-medium)', cursor: 'pointer',
                    border: `1px solid ${isCurrent ? 'var(--md-sys-color-primary)' : 'var(--md-sys-color-outline-variant)'}`,
                    backgroundColor: 'var(--md-sys-color-surface-container-high)',
                    color: 'inherit'
                  }}
                >
                  <div style={{ width: '24px', height: '24px', borderRadius: '6px', flexShrink: 0, backgroundColor: `#${(s.colourHex || s.colorHex || 'FFFFFF').replace('#', '')}`, border: '1px solid var(--md-sys-color-outline-variant)' }} />
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: '0.82rem', fontWeight: '600', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {s.name || `Spool #${s.spoolmanId}`}
                    </div>
                    <div style={{ fontSize: '0.72rem', color: 'var(--md-sys-color-outline)' }}>
                      #{s.spoolmanId} · {[s.brand, s.type].filter(Boolean).join(' ')} · {grams != null ? `${grams}g` : `${pct ?? '—'}%`}
                    </div>
                  </div>
                  {candidate?.uidMatch && <Badge tone="primary"><CreditCard size={9} /> tag</Badge>}
                  {isCurrent && <Badge tone="primary"><Check size={9} /> current</Badge>}
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}

function NewSpoolFromLane({ value, spools, busy, onChange, onClose, onCreate }) {
  const materials = useMemo(() => {
    const fromInventory = spools.map(s => s.type).filter(Boolean);
    return Array.from(new Set([...COMMON_MATERIALS, ...fromInventory]));
  }, [spools]);
  const brands = useMemo(
    () => Array.from(new Set(spools.map(s => s.brand).filter(Boolean))).sort(),
    [spools]);

  const set = (patch) => onChange({ ...value, ...patch });
  const lane = value.lane;

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-content" style={{ maxWidth: '460px' }} onClick={e => e.stopPropagation()}>
        <div className="modal-header">
          <h2 style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            <Plus size={18} /> New spool — Extruder {lane.extruder}
          </h2>
          <button className="modal-close" onClick={onClose}><X size={20} /></button>
        </div>
        <div className="modal-body" style={{ display: 'grid', gap: '0.85rem' }}>
          {lane.cardUid && (
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', fontSize: '0.75rem', color: 'var(--md-sys-color-outline)' }}>
              <CreditCard size={12} />
              <span style={{ fontFamily: 'monospace' }}>{lane.cardUid}</span>
              <span>(will be linked)</span>
            </div>
          )}
          <div>
            <label className="form-label" style={{ fontSize: '0.75rem' }}>Name</label>
            <input className="form-input" value={value.name} onChange={e => set({ name: e.target.value })} placeholder="e.g. Black PLA" />
          </div>
          <div>
            <label className="form-label" style={{ fontSize: '0.75rem' }}>Brand</label>
            <input className="form-input" list="printer-brands" value={value.brand} onChange={e => set({ brand: e.target.value })} placeholder="Generic" />
            <datalist id="printer-brands">
              {brands.map(b => <option key={b} value={b} />)}
            </datalist>
          </div>
          <div className="modal-two-col" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem' }}>
            <div>
              <label className="form-label" style={{ fontSize: '0.75rem' }}>Material</label>
              <select className="form-input" value={value.material} onChange={e => set({ material: e.target.value })}>
                {materials.map(m => <option key={m} value={m}>{m}</option>)}
              </select>
            </div>
            <div>
              <label className="form-label" style={{ fontSize: '0.75rem' }}>Sub-type</label>
              <input className="form-input" value={value.subType} onChange={e => set({ subType: e.target.value })} placeholder="Silk, Matte…" />
            </div>
          </div>
          <div className="modal-two-col" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem' }}>
            <div>
              <label className="form-label" style={{ fontSize: '0.75rem' }}>Colour</label>
              <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center' }}>
                <input type="color" value={value.colour} onChange={e => set({ colour: e.target.value })} style={{ width: '48px', height: '38px', padding: 0, border: 'none', background: 'none', cursor: 'pointer', flexShrink: 0 }} />
                <input className="form-input" value={value.colour} onChange={e => set({ colour: e.target.value })} style={{ fontFamily: 'monospace' }} />
              </div>
            </div>
            <div>
              <label className="form-label" style={{ fontSize: '0.75rem' }}>Net weight (g)</label>
              <input className="form-input" type="number" min="1" value={value.netWeight} onChange={e => set({ netWeight: e.target.value })} placeholder="1000" />
            </div>
          </div>
        </div>
        <div className="modal-footer" style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem', marginTop: '1.25rem' }}>
          <button className="btn btn-secondary" onClick={onClose} disabled={busy}>Cancel</button>
          <button className="btn btn-primary" onClick={onCreate} disabled={busy || !value.material} style={{ display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
            {busy ? <Loader2 size={14} className="spin" /> : <Save size={14} />}
            {busy ? 'Adding…' : 'Add & link'}
          </button>
        </div>
      </div>
    </div>
  );
}

function FilamentEditor({ value, spools, onChange, onClose, onApply }) {
  const materials = useMemo(() => {
    const fromInventory = spools.map(s => s.type).filter(Boolean);
    return Array.from(new Set([...COMMON_MATERIALS, ...fromInventory]));
  }, [spools]);
  const brands = useMemo(
    () => Array.from(new Set(spools.map(s => s.brand).filter(Boolean))).sort(),
    [spools]);

  const set = (patch) => onChange({ ...value, ...patch });

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-content" style={{ maxWidth: '460px' }} onClick={e => e.stopPropagation()}>
        <div className="modal-header">
          <h2 style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            <Pencil size={18} /> Set filament — Extruder {value.lane.extruder}
          </h2>
          <button className="modal-close" onClick={onClose}><X size={20} /></button>
        </div>
        <div className="modal-body" style={{ display: 'grid', gap: '0.85rem' }}>
          <p style={{ margin: 0, fontSize: '0.78rem', color: 'var(--md-sys-color-outline)' }}>
            Overrides lane settings without writing to the RFID tag.
          </p>
          <div>
            <label className="form-label" style={{ fontSize: '0.75rem' }}>Brand</label>
            <input
              className="form-input"
              list="printer-brands"
              value={value.vendor}
              onChange={e => set({ vendor: e.target.value })}
              placeholder="Generic"
            />
            <datalist id="printer-brands">
              {brands.map(b => <option key={b} value={b} />)}
            </datalist>
          </div>
          <div className="modal-two-col" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem' }}>
            <div>
              <label className="form-label" style={{ fontSize: '0.75rem' }}>Material</label>
              <select className="form-input" value={value.material} onChange={e => set({ material: e.target.value })}>
                {materials.map(m => <option key={m} value={m}>{m}</option>)}
              </select>
            </div>
            <div>
              <label className="form-label" style={{ fontSize: '0.75rem' }}>Sub-type</label>
              <input className="form-input" value={value.subType} onChange={e => set({ subType: e.target.value })} placeholder="Silk, Matte…" />
            </div>
          </div>
          <div>
            <label className="form-label" style={{ fontSize: '0.75rem' }}>Colour</label>
            <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center' }}>
              <input type="color" value={value.colour} onChange={e => set({ colour: e.target.value })} style={{ width: '48px', height: '38px', padding: 0, border: 'none', background: 'none', cursor: 'pointer', flexShrink: 0 }} />
              <input className="form-input" value={value.colour} onChange={e => set({ colour: e.target.value })} style={{ fontFamily: 'monospace' }} />
            </div>
          </div>
        </div>
        <div className="modal-footer" style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem', marginTop: '1.25rem' }}>
          <button className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" onClick={onApply} disabled={!value.material}>Apply</button>
        </div>
      </div>
    </div>
  );
}
