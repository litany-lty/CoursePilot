import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { FIELD, Group, Row } from "@/features/settings/primitives";
import { ipc } from "@/lib/ipc";
import { Button } from "@/ui/button";

const DEFAULT_MODEL = "jev-latest";

/** JEV 只做结构化判断，和上面的对话大模型分开保存。 */
export function JevSettings() {
  const { t } = useTranslation();
  const [apiKey, setApiKey] = useState("");
  const [model, setModel] = useState(DEFAULT_MODEL);
  const [configured, setConfigured] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const [hasKey, savedModel] = await Promise.all([
        ipc.secrets.has("jev_api_key").catch(() => false),
        ipc.settings.get("jev_model").catch(() => null),
      ]);
      if (cancelled) return;
      setConfigured(hasKey);
      if (savedModel?.trim()) setModel(savedModel.trim());
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  async function save() {
    setSaving(true);
    setFailed(false);
    try {
      if (apiKey.trim()) {
        await ipc.secrets.set("jev_api_key", apiKey.trim());
        setConfigured(true);
        setApiKey("");
      } else if (!configured) {
        setFailed(true);
        setMessage(t("llmSettings.jevKeyRequired"));
        return;
      }
      await ipc.settings.set("jev_model", model.trim() || DEFAULT_MODEL);
      setMessage(t("llmSettings.saved"));
    } catch (error) {
      setFailed(true);
      setMessage(t("llmSettings.saveFailed", { error: String(error) }));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Group header={t("llmSettings.jevTitle")} footnote={t("llmSettings.jevFootnote")}>
      <Row label={t("llmSettings.jevKey")} htmlFor="jev-api-key">
        <div className="w-full sm:w-72">
          <input
            id="jev-api-key"
            type="password"
            autoComplete="off"
            className={FIELD}
            placeholder={configured ? t("llmSettings.configured") : t("llmSettings.jevKeyPlaceholder")}
            value={apiKey}
            onChange={(event) => setApiKey(event.target.value)}
          />
        </div>
      </Row>
      <Row label={t("llmSettings.jevModel")} htmlFor="jev-model">
        <div className="w-full sm:w-72">
          <input
            id="jev-model"
            className={FIELD}
            value={model}
            onChange={(event) => setModel(event.target.value)}
          />
        </div>
      </Row>
      <div className="flex items-center gap-3 px-4 py-3">
        <Button size="sm" onClick={() => void save()} disabled={saving}>
          {saving ? t("llmSettings.saving") : t("llmSettings.save")}
        </Button>
        {message && (
          <span className={`text-xs ${failed ? "text-[var(--status-err)]" : "text-[var(--text-muted)]"}`}>
            {message}
          </span>
        )}
      </div>
    </Group>
  );
}
