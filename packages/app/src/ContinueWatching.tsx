import type { ContinueWatchingVisibility, HomeResult } from "@lumen/contracts";
import { Button } from "@lumen/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { X } from "lucide-react";
import { useId } from "react";
import { useRuntime } from "./Runtime";
import { useWorkspace } from "./Workspace";

export const useContinueWatchingVisibility = () => {
  const { scope } = useWorkspace();
  const runtime = useRuntime();
  const client = useQueryClient();
  return useMutation({
    // Never queue a write for a later connection or account.
    networkMode: "always",
    mutationFn: (input: ContinueWatchingVisibility) =>
      runtime.catalog.setContinueWatchingVisibility(input),
    onSuccess: async (allowed, { itemId, hidden }) => {
      const home = { queryKey: [...scope, "home"] };
      await client.cancelQueries(home);
      if (!allowed) {
        client.setQueryData(home.queryKey, null);
        return;
      }
      // A failed refresh must keep the confirmed dismissal without replacing a denial.
      if (hidden)
        client.setQueryData<HomeResult>(home.queryKey, (data) =>
          data == null
            ? data
            : {
                ...data,
                continueWatching: data.continueWatching.filter((item) => item.id !== itemId),
              },
        );
      void client.invalidateQueries(home);
      void client.invalidateQueries({ queryKey: [...scope, "item", itemId] });
    },
  });
};

const focusIfLost = (button: HTMLElement | null) => {
  if (document.activeElement === document.body) button?.focus({ preventScroll: true });
};

export const VisibilityNotice = ({
  update,
}: {
  readonly update: ReturnType<typeof useContinueWatchingVisibility>;
}): React.ReactElement | null => {
  const description = useId();
  const input = update.variables;
  if (!input || (!update.isError && (!update.data || !input.hidden))) return null;
  return (
    <div className="toast">
      <span id={description} role={update.isError ? "alert" : "status"}>
        {update.isError
          ? "Couldn’t update Continue watching."
          : "Hidden from Continue watching. Progress saved. Resume to bring it back."}
      </span>
      <Button
        size="sm"
        ref={focusIfLost}
        aria-describedby={description}
        onClick={() => update.mutate(update.isError ? input : { ...input, hidden: false })}
      >
        {update.isError ? "Try again" : "Undo"}
      </Button>
      <Button variant="icon" size="sm" aria-label="Dismiss notice" onClick={() => update.reset()}>
        <X aria-hidden="true" size={15} />
      </Button>
    </div>
  );
};

export const RestoreContinueWatching = ({ itemId }: { readonly itemId: string }) => {
  const update = useContinueWatchingVisibility();
  return (
    <>
      <Button
        size="lg"
        disabled={update.isPending}
        onClick={() => update.mutate({ itemId, hidden: false })}
      >
        Restore to Continue watching
      </Button>
      <VisibilityNotice update={update} />
      {update.data === false ? (
        <span role="alert">You no longer have access to this title.</span>
      ) : null}
    </>
  );
};
