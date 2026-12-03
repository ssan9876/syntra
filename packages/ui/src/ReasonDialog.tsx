import { useEffect, useId, useState, type ReactNode } from 'react';
import { Alert } from './Alert.js';
import { Button } from './Button.js';
import { Dialog } from './Dialog.js';
import { Field } from './Field.js';
import { Textarea } from './Textarea.js';
import { useUiLocale } from './i18n.js';

export interface ReasonDialogValue {
  reason: string;
  /** `YYYY-MM-DD`, or '' when the date field is absent or left blank. */
  date: string;
}

export interface ReasonDialogProps {
  open: boolean;
  onClose(): void;
  title: string;
  /** A line above the fields: what is being decided, by name. */
  subject?: ReactNode;
  /** The text box's label. Without one there is no text box, only the date. */
  label?: string | undefined;
  /** Whether the text must be filled in. Default true. */
  required?: boolean | undefined;
  minLength?: number | undefined;
  maxLength?: number | undefined;
  /** An optional date field below the text box. */
  date?:
    | {
        label: string;
        required?: boolean | undefined;
        min?: string | undefined;
      }
    | undefined;
  confirmLabel: string;
  tone?: 'primary' | 'danger' | undefined;
  /**
   * Does the work. Throwing keeps the dialog open with what was typed and
   * shows `errorText(cause)` inline; resolving closes it.
   */
  onSubmit(value: ReasonDialogValue): Promise<void> | void;
  /** The message for a refusal; defaults to the error's own message. */
  errorText?: ((cause: unknown) => string) | undefined;
}

/**
 * Asks for a reason, and optionally a date, in the page.
 *
 * Replaces `window.prompt`: a native prompt cannot show what the server said
 * when it refuses, and loses what was typed.
 */
export function ReasonDialog({
  open,
  onClose,
  title,
  subject,
  label,
  required = true,
  minLength,
  maxLength,
  date,
  confirmLabel,
  tone = 'primary',
  onSubmit,
  errorText,
}: ReasonDialogProps) {
  const { t } = useUiLocale();
  const formId = useId();
  const [reason, setReason] = useState('');
  const [day, setDay] = useState('');
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  // Each opening starts empty.
  useEffect(() => {
    if (open) {
      setReason('');
      setDay('');
      setTouched(false);
      setFailure(null);
      setBusy(false);
    }
  }, [open]);

  const trimmed = reason.trim();
  const reasonError =
    label === undefined
      ? undefined
      : required && trimmed === ''
        ? t('ui.reason.required')
        : minLength !== undefined && trimmed !== '' && trimmed.length < minLength
          ? t('ui.reason.too_short', { count: minLength })
          : undefined;
  const dateError = date?.required && day === '' ? t('ui.reason.required') : undefined;

  async function submit() {
    setTouched(true);
    if (reasonError || dateError) return;
    setBusy(true);
    setFailure(null);
    try {
      await onSubmit({ reason: trimmed, date: day });
      setBusy(false);
      onClose();
    } catch (cause) {
      setBusy(false);
      setFailure(
        errorText
          ? errorText(cause)
          : cause instanceof Error && cause.message
            ? cause.message
            : t('ui.reason.failed'),
      );
    }
  }

  return (
    <Dialog
      open={open}
      onClose={() => {
        if (!busy) onClose();
      }}
      title={title}
      actions={
        <>
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            {t('ui.reason.cancel')}
          </Button>
          <Button variant={tone} type="submit" form={formId} loading={busy}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        noValidate
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        {subject && <div className="text-muted">{subject}</div>}
        {label !== undefined && (
          <Textarea
            label={label}
            value={reason}
            onChange={setReason}
            rows={3}
            maxLength={maxLength}
            required={required}
            autoFocus
            error={touched ? reasonError : undefined}
          />
        )}
        {date && (
          <Field
            label={date.label}
            type="date"
            value={day}
            onChange={setDay}
            min={date.min}
            autoFocus={label === undefined}
            required={date.required}
            error={touched ? dateError : undefined}
          />
        )}
        <div aria-live="polite">{failure && <Alert tone="danger">{failure}</Alert>}</div>
      </form>
    </Dialog>
  );
}
