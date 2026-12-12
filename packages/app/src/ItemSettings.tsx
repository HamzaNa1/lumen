import { Button, EmptyState, Modal, SegmentedControl } from "@lumen/ui";
import { useNavigate } from "@tanstack/react-router";
import { KeyRound } from "lucide-react";
import { useState } from "react";
import { EpisodeOrder } from "./EpisodeOrder";
import { MetadataMatch } from "./MetadataMatch";
import { useMetadataRefresh } from "./useMetadataRefresh";

type SettingsTab = "match" | "episode-order";

export const itemSettingsLabel = (kind: "movie" | "show") =>
  kind === "show" ? "Show settings" : "Movie settings";

export const ItemSettings = ({
  open,
  onOpenChange,
  itemId,
  kind,
  title,
  metadataProviderConfigured,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly itemId: string;
  readonly kind: "movie" | "show";
  readonly title: string;
  readonly metadataProviderConfigured: boolean;
}): React.ReactElement => {
  const navigate = useNavigate();
  const [tab, setTab] = useState<SettingsTab>("match");
  const [runId, setRunId] = useState<string>();
  // The refresh keeps running, and the page updates when it finishes, after the dialog closes.
  const refresh = useMetadataRefresh(runId);
  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title={itemSettingsLabel(kind)}
      description={title}
      className={`item-settings-dialog${metadataProviderConfigured ? " is-configured" : ""}`}
    >
      {metadataProviderConfigured ? (
        <>
          {kind === "show" ? (
            <div className="item-settings-tabs">
              <SegmentedControl
                label="Settings"
                value={tab}
                onValueChange={setTab}
                options={[
                  { value: "match", label: "TMDb match" },
                  { value: "episode-order", label: "Episode order" },
                ]}
              />
            </div>
          ) : null}
          <MetadataMatch
            itemId={itemId}
            title={title}
            hidden={tab !== "match"}
            refresh={refresh}
            onSaved={setRunId}
          />
          {kind === "show" ? (
            <EpisodeOrder
              itemId={itemId}
              hidden={tab !== "episode-order"}
              refresh={refresh}
              onSaved={setRunId}
            />
          ) : null}
        </>
      ) : (
        <EmptyState
          icon={KeyRound}
          title="TMDb is not set up"
          message={`${kind === "show" ? "Matches and episode orders" : "Matches"} come from TMDb. Add a TMDb API key in Libraries to choose them.`}
          action={
            <Button
              variant="primary"
              onClick={() => {
                onOpenChange(false);
                void navigate({ to: "/admin" });
              }}
            >
              Open Libraries
            </Button>
          }
        />
      )}
    </Modal>
  );
};
