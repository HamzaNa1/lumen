import type { CatalogItemDetails } from "@lumen/contracts";
import { Button, DropdownItem, DropdownMenu } from "@lumen/ui";
import { MoreHorizontal, RotateCcw, Settings2 } from "lucide-react";
import { useState } from "react";
import { useContinueWatchingVisibility, VisibilityNotice } from "./ContinueWatching";
import { ItemSettings, itemSettingsLabel } from "./ItemSettings";
import { useWorkspace } from "./Workspace";

export const ItemMenu = ({ details }: { readonly details: CatalogItemDetails }) => {
  const { account } = useWorkspace();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const update = useContinueWatchingVisibility();
  const { item, watchState } = details;
  const settingsKind =
    account.role === "admin" && (item.kind === "movie" || item.kind === "show") ? item.kind : null;
  const canRestore = watchState?.hiddenFromContinueWatching === true;
  if (!canRestore && settingsKind === null) return null;
  const label = `More options for ${item.title}`;
  return (
    <>
      <DropdownMenu
        trigger={
          <Button className="details-icon-button" size="lg" aria-label={label} title={label}>
            <MoreHorizontal aria-hidden="true" size={17} />
          </Button>
        }
      >
        {canRestore ? (
          <DropdownItem
            icon={<RotateCcw aria-hidden="true" size={15} />}
            disabled={update.isPending}
            onClick={() => update.mutate({ itemId: item.id, hidden: false })}
          >
            Restore to Continue watching
          </DropdownItem>
        ) : null}
        {settingsKind !== null ? (
          <DropdownItem
            icon={<Settings2 aria-hidden="true" size={15} />}
            onClick={() => setSettingsOpen(true)}
          >
            {itemSettingsLabel(settingsKind)}
          </DropdownItem>
        ) : null}
      </DropdownMenu>
      {settingsKind !== null ? (
        <ItemSettings
          open={settingsOpen}
          onOpenChange={setSettingsOpen}
          itemId={item.id}
          kind={settingsKind}
          title={item.title}
          metadataProviderConfigured={details.metadataProviderConfigured}
        />
      ) : null}
      <VisibilityNotice update={update} />
      {update.data === false ? (
        <span role="alert">You no longer have access to this title.</span>
      ) : null}
    </>
  );
};
