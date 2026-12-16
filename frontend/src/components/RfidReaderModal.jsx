import { useState, useEffect } from 'react';
import { X, Nfc, Check, AlertCircle, Link2 } from 'lucide-react';

export default function RfidReaderModal({
  isOpen,
  onClose,
  rfidReadStatus,
  rfidReadError,
  rfidReadPayload,
  rfidScannedUid = '',
  scannedSpool,
  spools = [],
  isAddEditModalOpen,
  startRfidReading,
  setRfidReadStatus,
  handleApplyRfidToForm,
  onLinkUidToExisting
}) {
  const [selectedSpoolId, setSelectedSpoolId] = useState('');

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const hasOpenSpoolFields = Boolean(rfidReadPayload && (rfidReadPayload.brand || rfidReadPayload.type || rfidReadPayload.colour_hex || rfidReadPayload.color_hex));

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-content" style={{ maxWidth: '520px' }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2 style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            <Nfc size={20} />
            Scan RFID / NFC Tag
          </h2>
          <button className="modal-close" onClick={onClose}>
            <X size={20} />
          </button>
        </div>

        <div className="nfc-scanning-view">
          <div className="nfc-icon-wrapper">
            <Nfc size={38} />
            {rfidReadStatus === 'scanning' && <div className="nfc-pulse" />}
          </div>

          {rfidReadStatus === 'idle' && (
            <div>
              <h3>Ready to Scan</h3>
              <p style={{ color: 'var(--md-sys-color-outline)', marginTop: '0.4rem', fontSize: '0.85rem' }}>
                Tap any linked RFID/NFC tag or OpenSpool tag.
              </p>
              {('NDEFReader' in window) && (
                <button className="btn btn-primary" style={{ marginTop: '1.25rem', width: '100%' }} onClick={startRfidReading}>
                  Start Scanning
                </button>
              )}
            </div>
          )}

          {rfidReadStatus === 'scanning' && (
            <div>
              <h3 style={{ color: 'var(--md-sys-color-primary)' }}>Hold Tag to Device</h3>
              <p style={{ color: 'var(--md-sys-color-outline)', marginTop: '0.4rem', fontSize: '0.85rem' }}>
                Scanning hardware UID &amp; NDEF records…
              </p>
            </div>
          )}

          {rfidReadStatus === 'success' && (
            <div>
              <h3 style={{ color: 'var(--md-sys-color-primary)', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '0.5rem' }}>
                <Check size={20} /> Spool Found
              </h3>
              <p style={{ color: 'var(--md-sys-color-outline)', marginTop: '0.4rem', fontSize: '0.85rem' }}>
                <strong>{scannedSpool?.brand} {scannedSpool?.name}</strong>
              </p>
            </div>
          )}

          {rfidReadStatus === 'notFound' && rfidReadPayload && (
            <div style={{ width: '100%', textAlign: 'left' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', color: 'var(--md-sys-color-tertiary)', marginBottom: '0.85rem', justifyContent: 'center' }}>
                <AlertCircle size={20} />
                <h3 style={{ margin: 0 }}>Unlinked Tag</h3>
              </div>

              {rfidScannedUid && (
                <div style={{ backgroundColor: 'var(--md-sys-color-surface-container)', padding: '0.75rem', borderRadius: '8px', border: '1px solid var(--md-sys-color-outline-variant)', marginBottom: '1rem', fontSize: '0.82rem' }}>
                  <div style={{ color: 'var(--md-sys-color-outline)', fontSize: '0.72rem', textTransform: 'uppercase' }}>Hardware UID</div>
                  <div style={{ fontFamily: 'monospace', fontWeight: '700', marginTop: '0.15rem' }}>{rfidScannedUid}</div>
                  {onLinkUidToExisting && spools.length > 0 && (
                    <div style={{ display: 'flex', gap: '0.5rem', marginTop: '0.65rem' }}>
                      <select
                        className="form-input"
                        value={selectedSpoolId}
                        onChange={(e) => setSelectedSpoolId(e.target.value)}
                        style={{ padding: '0.45rem 2rem 0.45rem 0.65rem', fontSize: '0.8rem' }}
                      >
                        <option value="">Link UID to existing spool…</option>
                        {spools.map(s => (
                          <option key={s.id} value={s.id}>
                            #{s.spoolmanId} — {s.brand} {s.name} ({s.type})
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={!selectedSpoolId}
                        style={{ flexShrink: 0, padding: '0.45rem 0.75rem', fontSize: '0.8rem' }}
                        onClick={() => {
                          const target = spools.find(s => s.id === selectedSpoolId);
                          if (target) onLinkUidToExisting(target);
                        }}
                      >
                        <Link2 size={14} /> Link
                      </button>
                    </div>
                  )}
                </div>
              )}

              {hasOpenSpoolFields && (
                <div style={{ backgroundColor: 'var(--md-sys-color-surface-container)', padding: '0.85rem', borderRadius: '8px', border: '1px solid var(--md-sys-color-outline-variant)', marginBottom: '1rem' }}>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.65rem', fontSize: '0.82rem' }}>
                    <div>
                      <span style={{ color: 'var(--md-sys-color-outline)', display: 'block', fontSize: '0.72rem' }}>Brand</span>
                      <strong>{rfidReadPayload.brand || 'Generic'}</strong>
                    </div>
                    <div>
                      <span style={{ color: 'var(--md-sys-color-outline)', display: 'block', fontSize: '0.72rem' }}>Material</span>
                      <strong>{rfidReadPayload.type || 'PLA'}</strong>
                    </div>
                    <div>
                      <span style={{ color: 'var(--md-sys-color-outline)', display: 'block', fontSize: '0.72rem' }}>Colour</span>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
                        <span style={{ display: 'inline-block', width: '12px', height: '12px', borderRadius: '50%', backgroundColor: `#${rfidReadPayload.colour_hex || rfidReadPayload.color_hex || '7F8C8D'}` }} />
                        <strong>#{rfidReadPayload.colour_hex || rfidReadPayload.color_hex || '7F8C8D'}</strong>
                      </div>
                    </div>
                    <div>
                      <span style={{ color: 'var(--md-sys-color-outline)', display: 'block', fontSize: '0.72rem' }}>Temps</span>
                      <strong>{rfidReadPayload.min_temp || '200'}–{rfidReadPayload.max_temp || '220'}°C</strong>
                    </div>
                  </div>
                </div>
              )}

              <div style={{ display: 'flex', gap: '0.75rem' }}>
                <button className="btn btn-secondary" style={{ flex: 1 }} onClick={() => setRfidReadStatus('idle')}>
                  Rescan
                </button>
                <button className="btn btn-primary" style={{ flex: 1 }} onClick={handleApplyRfidToForm}>
                  {isAddEditModalOpen ? 'Apply to Form' : 'Create Spool'}
                </button>
              </div>
            </div>
          )}

          {rfidReadStatus === 'error' && (
            <div>
              <h3 style={{ color: 'var(--md-sys-color-error)' }}>Read Failed</h3>
              <p style={{ color: 'var(--md-sys-color-error)', marginTop: '0.5rem', fontSize: '0.85rem', padding: '0.5rem', backgroundColor: 'var(--md-sys-color-error-container)', borderRadius: '6px' }}>
                {rfidReadError}
              </p>
              <div style={{ display: 'flex', gap: '0.5rem', marginTop: '1.25rem' }}>
                <button className="btn btn-secondary" style={{ flex: 1 }} onClick={() => setRfidReadStatus('idle')}>
                  Retry
                </button>
                <button className="btn btn-primary" style={{ flex: 1 }} onClick={onClose}>
                  Close
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
