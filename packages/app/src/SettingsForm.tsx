import { Button } from "@lumen/ui";
import { replaceEqualDeep, useMutation } from "@tanstack/react-query";
import { CircleAlert, CircleCheck, Save } from "lucide-react";
import { type ReactNode, useState } from "react";
import { errorMessage } from "./format";

export const SettingsForm = <T extends object>({
  name,
  saved,
  save,
  children,
}: {
  readonly name: string;
  readonly saved: T;
  readonly save: (value: T, changes: Partial<T>) => Promise<void>;
  readonly children: (value: T, change: (patch: Partial<T>) => void, saving: boolean) => ReactNode;
}) => {
  const [draft, setDraft] = useState<Partial<T>>({});
  const changes = { ...draft };
  for (const key in changes) {
    if (replaceEqualDeep(saved[key], changes[key]) === saved[key]) delete changes[key];
  }
  const dirty = Object.keys(changes).length > 0;
  const value = { ...saved, ...changes };
  const update = useMutation({
    // A disconnected server should show Retry, and device settings can still save offline.
    networkMode: "always",
    mutationFn: () => save(value, changes),
    onSuccess: () => setDraft({}),
  });
  const change = (patch: Partial<T>) => {
    if (update.isPending) return;
    update.reset();
    setDraft({ ...changes, ...patch });
  };
  const disabled = !dirty || update.isPending;
  return (
    <form
      className="settings-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (!disabled) update.mutate();
      }}
    >
      <div className="settings-form-body">
        <fieldset className="settings-stack" disabled={update.isPending}>
          {children(value, change, update.isPending)}
        </fieldset>
      </div>
      <footer className="settings-footer">
        {update.isError ? (
          <p role="alert" className="settings-save-error">
            <CircleAlert aria-hidden="true" size={16} />
            <span>{errorMessage(update.error, "Couldn’t save changes. Please try again.")}</span>
          </p>
        ) : (
          <p role="status" className={update.isSuccess ? "form-success" : undefined}>
            {update.isPending ? (
              <>
                <Save aria-hidden="true" size={16} />
                Saving changes…
              </>
            ) : update.isSuccess ? (
              <>
                <CircleCheck aria-hidden="true" size={16} />
                {name} settings saved.
              </>
            ) : dirty ? (
              "Unsaved changes"
            ) : null}
          </p>
        )}
        <div className="dialog-actions">
          <Button
            variant="ghost"
            disabled={disabled}
            onClick={() => {
              setDraft({});
              update.reset();
            }}
          >
            Discard changes
          </Button>
          <Button
            type="submit"
            variant="primary"
            aria-label={
              update.isError || update.isPending ? undefined : `Save ${name.toLowerCase()} settings`
            }
            disabled={disabled}
          >
            {update.isPending ? "Saving…" : update.isError ? "Retry" : "Save"}
          </Button>
        </div>
      </footer>
    </form>
  );
};
