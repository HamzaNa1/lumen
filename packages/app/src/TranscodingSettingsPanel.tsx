import { TRANSCODING_LIMITS } from "@lumen/contracts";
import { Button, SelectField, SwitchField, TextField } from "@lumen/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Cpu, Gauge } from "lucide-react";
import { errorMessage } from "./format";
import { useRuntime } from "./Runtime";
import { SettingsForm } from "./SettingsForm";
import { SettingsSection } from "./SettingsSection";

export const TranscodingSettingsPanel = ({ connectionId }: { readonly connectionId: string }) => {
  const runtime = useRuntime();
  const queryClient = useQueryClient();
  const queryKey = ["transcoding-settings", connectionId];
  const settings = useQuery({ queryKey, queryFn: () => runtime.admin.transcodingSettings() });
  if (settings.isPending) return <p role="status">Loading transcoding settings…</p>;
  if (settings.isLoadingError)
    return (
      <div role="alert">
        {errorMessage(settings.error, "Could not load transcoding settings")}
        <Button onClick={() => void settings.refetch()}>Retry</Button>
      </div>
    );
  return (
    <SettingsForm
      name="Transcoding"
      saved={settings.data}
      save={async (value) => {
        queryClient.setQueryData(queryKey, await runtime.admin.updateTranscodingSettings(value));
      }}
    >
      {(value, change, saving) => (
        <>
          <SwitchField
            disabled={saving}
            label="Enable transcoding"
            checked={value.enabled}
            onCheckedChange={(enabled) => change({ enabled })}
            description="Convert media when a device needs a different format or quality."
          />
          <SettingsSection icon={Cpu} title="Encoding">
            <div className="settings-fields">
              <SelectField
                disabled={saving}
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
              disabled={saving}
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
        </>
      )}
    </SettingsForm>
  );
};
