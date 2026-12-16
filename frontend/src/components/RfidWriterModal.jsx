import { useEffect } from 'react';
import { X, Nfc, Check, BookOpen, Link2 } from 'lucide-react';
import { toast } from 'sonner';

export default function RfidWriterModal({
  isOpen,
  onClose,
  activeNfcSpool,
  isNfcSupported = false,
  nfcStatus,
  nfcErrorMsg,
  setNfcStatus,
  handleWriteNfc,
  handleLinkNfcUidOnly,
  generateOpenSpoolPayload
}) {
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen || !activeNfcSpool) return null;

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-content" style={{ maxWidth: '480px' }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2>RFID / NFC Tag</h2>
          <button className="modal-close" onClick={onClose}>
            <X size={20} />
          </button>
        </div>

        <div className="nfc-scanning-view">
          <div className="nfc-icon-wrapper">
            <Nfc size={38} />
            {nfcStatus === 'scanning' && <div className="nfc-pulse" />}
            {nfcStatus === 'writing' && <div className="nfc-pulse" style={{ animationDuration: '0.8s' }} />}
          </div>

          {nfcStatus === 'idle' && (
            <div style={{ width: '100%' }}>
              <h3>{activeNfcSpool.brand} {activeNfcSpool.name}</h3>
              <p style={{ color: 'var(--md-sys-color-outline)', marginTop: '0.4rem', fontSize: '0.82rem' }}>
                {isNfcSupported
                  ? 'Tap any tag to link its hardware UID (Spoolman v0.27 native), or write an OpenSpool JSON payload.'
                  : 'Web NFC requires Chrome on Android. Copy the OpenSpool JSON below for external NFC writer apps.'}
              </p>
              {isNfcSupported && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem', marginTop: '1.25rem' }}>
                  {handleLinkNfcUidOnly && (
                    <button className="btn btn-primary" style={{ width: '100%', justifyContent: 'center' }} onClick={handleLinkNfcUidOnly}>
                      <Link2 size={16} /> Link Tag UID (Read-Only / Blank)
                    </button>
                  )}
                  <button className="btn btn-secondary" style={{ width: '100%', justifyContent: 'center' }} onClick={handleWriteNfc}>
                    <Nfc size={16} /> Write OpenSpool NDEF + Link UID
                  </button>
                </div>
              )}
            </div>
          )}

          {nfcStatus === 'scanning' && (
            <div>
              <h3 style={{ color: 'var(--md-sys-color-primary)' }}>Hold Tag to Device</h3>
              <p style={{ color: 'var(--md-sys-color-outline)', marginTop: '0.4rem', fontSize: '0.85rem' }}>
                Waiting for NFC tag…
              </p>
            </div>
          )}

          {nfcStatus === 'writing' && (
            <div>
              <h3 style={{ color: 'var(--md-sys-color-primary)' }}>Writing OpenSpool…</h3>
              <p style={{ color: 'var(--md-sys-color-outline)', marginTop: '0.4rem', fontSize: '0.85rem' }}>
                Keep tag steady…
              </p>
            </div>
          )}

          {nfcStatus === 'success' && (
            <div style={{ width: '100%' }}>
              <h3 style={{ color: 'var(--md-sys-color-primary)', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '0.5rem' }}>
                <Check size={20} /> Tag Linked
              </h3>
              <p style={{ color: 'var(--md-sys-color-outline)', marginTop: '0.4rem', fontSize: '0.85rem' }}>
                Linked to spool {activeNfcSpool.name} ({activeNfcSpool.id}).
              </p>
              <button className="btn btn-secondary" style={{ marginTop: '1.25rem', width: '100%' }} onClick={onClose}>
                Done
              </button>
            </div>
          )}

          {nfcStatus === 'error' && (
            <div style={{ width: '100%' }}>
              <h3 style={{ color: 'var(--md-sys-color-error)' }}>NFC Error</h3>
              <p style={{ color: 'var(--md-sys-color-error)', marginTop: '0.5rem', fontSize: '0.85rem', padding: '0.5rem', backgroundColor: 'var(--md-sys-color-error-container)', borderRadius: '6px' }}>
                {nfcErrorMsg}
              </p>
              <div style={{ display: 'flex', gap: '0.5rem', marginTop: '1.25rem' }}>
                <button className="btn btn-secondary" style={{ flex: 1 }} onClick={() => setNfcStatus('idle')}>
                  Retry
                </button>
                <button className="btn btn-primary" style={{ flex: 1 }} onClick={onClose}>
                  Close
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Offline JSON Payload Copy Fallback */}
        <div className="nfc-fallback-section">
          <span style={{ fontSize: '0.85rem', fontWeight: '700', display: 'flex', alignItems: 'center', gap: '0.4rem', color: 'var(--md-sys-color-on-background)' }}>
            <BookOpen size={14} />
            OpenSpool Payload (application/json)
          </span>
          <pre className="code-block">
            {JSON.stringify(generateOpenSpoolPayload(activeNfcSpool), null, 2)}
          </pre>
          <button
            className="btn btn-secondary"
            style={{ width: '100%', fontSize: '0.8rem', padding: '0.5rem' }}
            onClick={() => {
              navigator.clipboard.writeText(JSON.stringify(generateOpenSpoolPayload(activeNfcSpool), null, 2));
              toast.success('Copied to clipboard.');
            }}
          >
            Copy JSON Payload
          </button>
        </div>
      </div>
    </div>
  );
}
