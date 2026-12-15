// Modal + confirm — the React equivalent of showModal/closeModal/
// confirmModal in js/render.js. A context provides `openModal(node)`
// (arbitrary JSX content) and `confirm(title, body, buttons)` where
// buttons are [{label, primary, fn}] exactly as in vanilla. The modal
// renders into the App tree; the CSS classes (.modal-bg, .modal) are
// the vanilla ones so the styling is identical.
import React, { createContext, useContext, useState, useCallback } from 'react';

const ModalContext = createContext(null);

export function useModal() {
  const ctx = useContext(ModalContext);
  if (!ctx) throw new Error('useModal must be used inside <ModalProvider>');
  return ctx;
}

export function ModalProvider({ children }) {
  const [content, setContent] = useState(null);
  const [wide, setWide] = useState(false);

  const closeModal = useCallback(() => { setContent(null); setWide(false); }, []);

  // openModal(node, {wide}) — wide renders .modal.wide (max-width
  // 680px, vanilla's spell/feature detail + item picker width).
  const openModal = useCallback((node, opts) => {
    setWide(!!(opts && opts.wide));
    setContent(node);
  }, []);

  // confirm(title, body, buttons) — buttons: [{label, primary, fn}].
  // Clicking a button closes the modal, then runs fn (vanilla ran fn
  // from the button handler after closing too).
  const confirm = useCallback((title, body, buttons) => {
    setContent(
      <div>
        <h2>{title}</h2>
        <p>{body}</p>
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 12 }}>
          {(buttons || []).map((b, i) => (
            <button
              key={i}
              className={b.primary ? 'small primary' : 'small'}
              onClick={() => {
                setContent(null);
                if (b.fn) b.fn();
              }}
            >
              {b.label}
            </button>
          ))}
        </div>
      </div>
    );
  }, []);

  const value = { openModal, closeModal, confirm };
  return (
    <ModalContext.Provider value={value}>
      {children}
      {content !== null && (
        <div className="modal-bg open" onClick={closeModal}>
          <div className={wide ? 'modal wide' : 'modal'} onClick={(e) => e.stopPropagation()}>
            {content}
            <button className="small" onClick={closeModal} style={{ position: 'absolute', top: 8, right: 8 }}>✕</button>
          </div>
        </div>
      )}
    </ModalContext.Provider>
  );
}
