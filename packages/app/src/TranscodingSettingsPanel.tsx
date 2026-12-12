import { TRANSCODING_LIMITS, type TranscodingSettings } from "@lumen/contracts";
import { Button, Form, SelectField, SwitchField, TextField } from "@lumen/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Cpu, Gauge } from "lucide-react";
import { useState } from "react";
import { errorMessage } from "./format";
import { useRuntime } from "./Runtime";
import { SettingsSection } from "./SettingsSection";

export const TranscodingSettingsPanel = ({ connectionId }: { readonly connectionId: string }) => {
  const runtime = useRuntime();
  const queryClient = useQueryClient();
  const queryKey = ["transcoding-settings", connectionId];
  const settings = useQuery({ queryKey, queryFn: () => runtime.admin.transcodingSettings() });
  const [draft, setDraft] = useState<TranscodingSettings | null>(null);
  const update = useMutation({
    mutationFn: (value: TranscodingSettings) => runtime.admin.updateTranscodingSettings(value),
    onSuccess: (value) => {
      queryClient.setQueryData(queryKey, value);
      setDraft(null);
    },
  });
  const value = draft ?? settings.data;
  const change = (patch: Partial<TranscodingSettings>) => {
    if (update.isPending) return;
    if (value) setDraft({ ...value, ...patch });
    update.reset();
  };
  return (
    <>
      {settings.isPending ? (
        <p role="status">Loading transcoding settings…</p>
      ) : settings.isError ? (
        <div role="alert">
          {errorMessage(settings.error, "Could not load transcoding settings")}
          <Button onClick={() => void settings.refetch()}>Retry</Button>
        </div>
      ) : value ? (
        <Form
          className="transcoding-form"
          onSubmit={(event) => {
            event.preventDefault();
            update.mutate(value);
          }}
        >
          <div className="transcoding-body">
            <fieldset className="settings-stack" disabled={update.isPending}>
              <SwitchField
                disabled={update.isPending}
                label="Enable transcoding"
                checked={value.enabled}
                onCheckedChange={(enabled) => change({ enabled })}
                description="Convert media when a device needs a different format or quality."
              />
              <SettingsSection icon={Cpu} title="Encoding">
                <div className="settings-fields">
                  <SelectField
                    disabled={update.isPending}
                    label="Video encoder"
                    value={value.encoder}
                    options={[
                      { value: "cpu", label: "CPU (software)" },
                      { value: "nvenc", label: "NVIDIA NVENC" },
                      { value: "vaapi", label: "VAAPI (Intel / AMD on Linux)" },
                    ]}
                    onValueChange={(encoder) =>
                      change({
                        encoder,
                        gpus: encoder === "vaapi" ? ["/dev/dri/renderD128"] : ["0"],
                      })
                    }
                  />
                  <TextField
                    label="FFmpeg executable"
                    value={value.ffmpeg}
                    onValueChange={(ffmpeg) => change({ ffmpeg })}
                    required
                    description="Use a name on the server’s PATH or a full path."
                  />
                </div>
                {value.encoder !== "cpu" ? (
                  <TextField
                    label="GPU devices"
                    value={value.gpus.join(",")}
                    onValueChange={(text) =>
                      change({ gpus: text.split(",").map((item) => item.trim()) })
                    }
                    description={
                      value.encoder === "vaapi"
                        ? "Separate render paths with commas. Lumen uses the least busy device."
                        : "Separate GPU numbers with commas (e.g. 0,1). Lumen uses the least busy device."
                    }
                  />
                ) : null}
                <SwitchField
                  disabled={update.isPending}
                  label="Allow software video encoding"
                  checked={value.softwareVideo}
                  onCheckedChange={(softwareVideo) => change({ softwareVideo })}
                  description="Required for CPU encoding and WebM output. Lumen won’t switch to CPU if a GPU fails."
                />
              </SettingsSection>
              <SettingsSection icon={Gauge} title="Job limits">
                <div className="settings-fields">
                  <TextField
                    label="CPU threads per job"
                    type="number"
                    min={1}
                    max={TRANSCODING_LIMITS.threads}
                    value={String(value.threads)}
                    onValueChange={(text) => change({ threads: Number(text) })}
                    required
                  />
                  <TextField
                    label="Maximum concurrent jobs"
                    type="number"
                    min={1}
                    max={TRANSCODING_LIMITS.maxJobs}
                    value={String(value.maxJobs)}
                    onValueChange={(text) => change({ maxJobs: Number(text) })}
                    required
                  />
                  {value.encoder !== "cpu" ? (
                    <TextField
                      label="Maximum jobs per GPU"
                      type="number"
                      min={1}
                      max={TRANSCODING_LIMITS.gpuJobs}
                      value={String(value.gpuJobs)}
                      onValueChange={(text) => change({ gpuJobs: Number(text) })}
                      required
                    />
                  ) : null}
                </div>
              </SettingsSection>
            </fieldset>
          </div>
          <footer className="transcoding-footer">
            {update.isError ? (
              <p role="alert" className="form-error">
                {errorMessage(update.error, "Could not save transcoding settings")}
              </p>
            ) : null}
            {update.isSuccess ? (
              <p role="status" className="form-success">
                Transcoding settings saved.
              </p>
            ) : null}
            <div className="dialog-actions">
              <Button
                variant="ghost"
                disabled={draft === null || update.isPending}
                onClick={() => {
                  setDraft(null);
                  update.reset();
                }}
              >
                Discard changes
              </Button>
              <Button
                type="submit"
                variant="primary"
                aria-label="Save transcoding settings"
                disabled={draft === null || update.isPending}
              >
                {update.isPending ? "Saving…" : "Save"}
              </Button>
            </div>
          </footer>
        </Form>
      ) : null}
    </>
  );
};
