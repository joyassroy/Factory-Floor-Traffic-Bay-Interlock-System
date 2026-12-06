import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';

interface Props {
  open: boolean;
  onClose: () => void;
  onCreate: (payload: { junction_id: string; name: string; description: string }) => Promise<void>;
}

export function CreateJunctionDialog({ open, onClose, onCreate }: Props) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [junctionId, setJunctionId] = useState('junction-b');
  const [name, setName] = useState('Junction B — Packaging & Dock Bay');
  const [description, setDescription] = useState(
    'Secondary AGV cross-corridor linking Line 2 and Loading Bay B.',
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      await onCreate({
        junction_id: junctionId.trim().toLowerCase(),
        name: name.trim(),
        description: description.trim(),
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create junction');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="modal-dialog"
      aria-labelledby="create-junction-title"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      <div className="modal-dialog__header">
        <h2 id="create-junction-title">Provision New Floor Junction</h2>
        <button
          type="button"
          className="btn btn--ghost btn--icon"
          onClick={onClose}
          aria-label="Close dialog"
        >
          <X size={18} aria-hidden="true" />
        </button>
      </div>

      <form onSubmit={handleSubmit} className="modal-form">
        {error && (
          <div className="inline-alert inline-alert--danger" role="alert">
            {error}
          </div>
        )}

        <div className="form-field">
          <label htmlFor="new-junction-id">
            Junction ID <span aria-hidden="true">*</span>
          </label>
          <span id="new-junction-id-hint" className="field-hint">
            Lowercase slug, 2–40 chars (e.g., <code>junction-b</code>)
          </span>
          <input
            id="new-junction-id"
            name="junction_id"
            type="text"
            required
            pattern="[a-z0-9][a-z0-9\-]{1,39}"
            aria-describedby="new-junction-id-hint"
            value={junctionId}
            onChange={(e) => setJunctionId(e.target.value)}
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
          />
        </div>

        <div className="form-field">
          <label htmlFor="new-junction-name">
            Display Name <span aria-hidden="true">*</span>
          </label>
          <input
            id="new-junction-name"
            name="name"
            type="text"
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </div>

        <div className="form-field">
          <label htmlFor="new-junction-desc">Corridor Description</label>
          <textarea
            id="new-junction-desc"
            name="description"
            rows={3}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        </div>

        <div className="modal-form__actions">
          <button type="button" className="btn btn--secondary" onClick={onClose} disabled={submitting}>
            Cancel
          </button>
          <button type="submit" className="btn btn--primary" disabled={submitting}>
            {submitting ? 'Provisioning…' : 'Create Junction'}
          </button>
        </div>
      </form>
    </dialog>
  );
}
