/**
 * 锐唐阁 (TangWorks) 内置「桌面宠物」插件设置页：
 *  - 基础配置：启用/停用、大小缩放、状态气泡、重置位置
 *  - 本地已安装宠物画廊：内置「锐唐小蓝猫」+ 自动发现 `~/.tangworks/pets`、`~/.codeg/pets`、`~/.codex/pets` + 导入本地精灵图
 *  - 在线宠物市场（`codex-pets.net`）：搜索与一键下载安装
 */
import { useCallback, useEffect, useRef, useState, type ChangeEvent } from "react";
import clsx from "clsx";
import type { PetMarketplaceItem, PetSummary } from "@/bindings";
import { useTx } from "@/platform/i18n";
import { call, commands, isTauri } from "@/platform/ipc";
import { Button, Checkbox, Icon, Spinner, T } from "@/ui";
import { BuiltinTangCat } from "./PetSprite";
import { BUILTIN_PET_ID, useDesktopPet } from "./store";
import styles from "./DesktopPet.module.css";

export function DesktopPetSettingsPage() {
  const tx = useTx();
  const enabled = useDesktopPet((s) => s.enabled);
  const activePetId = useDesktopPet((s) => s.activePetId);
  const scale = useDesktopPet((s) => s.scale);
  const showBubble = useDesktopPet((s) => s.showBubble);
  const setEnabled = useDesktopPet((s) => s.setEnabled);
  const setActivePetId = useDesktopPet((s) => s.setActivePetId);
  const setScale = useDesktopPet((s) => s.setScale);
  const setShowBubble = useDesktopPet((s) => s.setShowBubble);
  const resetPosition = useDesktopPet((s) => s.resetPosition);

  const [localPets, setLocalPets] = useState<PetSummary[]>([]);
  const [loadingLocal, setLoadingLocal] = useState(false);
  const [marketQuery, setMarketQuery] = useState("");
  const [marketPets, setMarketPets] = useState<PetMarketplaceItem[]>([]);
  const [loadingMarket, setLoadingMarket] = useState(false);
  const [installingId, setInstallingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const loadLocalPets = useCallback(async () => {
    if (!isTauri()) return;
    setLoadingLocal(true);
    try {
      const list = await call(commands.petList());
      setLocalPets(list);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoadingLocal(false);
    }
  }, []);

  const loadMarketplace = useCallback(async (q: string) => {
    if (!isTauri()) return;
    setLoadingMarket(true);
    setError(null);
    try {
      const res = await call(commands.petMarketplaceList(q.trim() || null, 1, null));
      setMarketPets(res.pets);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoadingMarket(false);
    }
  }, []);

  useEffect(() => {
    queueMicrotask(() => {
      void loadLocalPets();
    });
  }, [loadLocalPets]);

  const handleInstallMarketPet = async (item: PetMarketplaceItem) => {
    setInstallingId(item.id);
    setError(null);
    try {
      await call(commands.petMarketplaceInstall(item.id, item.downloadUrl));
      await loadLocalPets();
      setActivePetId(item.id);
      setEnabled(true);
      setMarketPets((prev) => prev.map((p) => (p.id === item.id ? { ...p, alreadyInstalled: true } : p)));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setInstallingId(null);
    }
  };

  const handleDeleteLocalPet = async (id: string) => {
    try {
      await call(commands.petDelete(id));
      if (activePetId === id) setActivePetId(BUILTIN_PET_ID);
      await loadLocalPets();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleUploadSpritesheet = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = typeof reader.result === "string" ? reader.result : "";
      if (!dataUrl) return;
      const base = file.name.replace(/\.[^.]+$/, "");
      const slug =
        base
          .toLowerCase()
          .replace(/[^a-z0-9_-]+/g, "-")
          .replace(/^-+|-+$/g, "")
          .slice(0, 48) || `pet-${Date.now().toString(36)}`;
      void call(commands.petAdd(slug, base || slug, "Imported custom spritesheet", dataUrl))
        .then(async (added) => {
          await loadLocalPets();
          setActivePetId(added.id);
          setEnabled(true);
        })
        .catch((err: unknown) => {
          setError(err instanceof Error ? err.message : String(err));
        });
    };
    reader.readAsDataURL(file);
  };

  return (
    <div className={styles.settingsPage}>
      {/* 基础设置 */}
      <section className={styles.settingsSection}>
        <h3 className={styles.sectionHeading}>
          <T>Desktop Pet</T>
        </h3>
        <p className={styles.sectionSub}>
          <T>
            Built-in Codeg-compatible desktop companion. Reacts to coding agent activity and supports ~/.codeg/pets and
            codex-pets.net spritesheets.
          </T>
        </p>

        <div className={styles.controlRow}>
          <Checkbox checked={enabled} onChange={setEnabled} label={tx("Enable Desktop Pet")} />
          <Checkbox checked={showBubble} onChange={setShowBubble} label={tx("Show Agent Status Bubble")} />
        </div>

        <div className={styles.controlRow}>
          <div className={styles.controlGroup}>
            <span className={styles.sectionSub}>
              <T>Pet Size</T>: {Math.round(scale * 100)}%
            </span>
            <input
              type="range"
              min={0.5}
              max={1.4}
              step={0.05}
              value={scale}
              className={styles.scaleSlider}
              onChange={(e) => setScale(Number(e.target.value))}
            />
          </div>
          <Button size="small" onClick={resetPosition}>
            <T>Reset Pet Position</T>
          </Button>
        </div>
      </section>

      {/* 已安装宠物 */}
      <section className={styles.settingsSection}>
        <div className={styles.controlRow}>
          <div>
            <h3 className={styles.sectionHeading}>
              <T>Installed Pets</T>
            </h3>
            <p className={styles.sectionSub}>
              <T>Automatically discovers pets from ~/.tangworks/pets, ~/.codeg/pets and ~/.codex/pets.</T>
            </p>
          </div>
          <div className={styles.controlGroup}>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/webp,image/png"
              style={{ display: "none" }}
              onChange={handleUploadSpritesheet}
            />
            <Button size="small" onClick={() => fileInputRef.current?.click()} disabled={!isTauri()}>
              <Icon name="plus" size={12} />
              <T>Import Spritesheet…</T>
            </Button>
            <Button size="small" onClick={() => void loadLocalPets()} disabled={loadingLocal || !isTauri()}>
              {loadingLocal ? <Spinner size={12} /> : <Icon name="refresh" size={12} />}
              <T>Refresh</T>
            </Button>
          </div>
        </div>

        <div className={styles.petGrid}>
          {/* 内置零依赖锐唐小蓝猫 */}
          <div className={clsx(styles.petCard, activePetId === BUILTIN_PET_ID && styles.petCardActive)}>
            <div className={styles.petCardTop}>
              <span className={styles.petCardName}>TangCat</span>
              <span className={styles.petCardSource}>
                <T>Built-in</T>
              </span>
            </div>
            <div style={{ display: "flex", justifyContent: "center", padding: "4px 0" }}>
              <BuiltinTangCat state="idle" scale={0.75} label="TangCat" />
            </div>
            <div className={styles.petCardDesc}>
              <T>Default animated companion for TangWorks with full 9-state reactions.</T>
            </div>
            <div className={styles.petCardActions}>
              <Button
                size="small"
                variant={activePetId === BUILTIN_PET_ID ? "primary" : "secondary"}
                onClick={() => {
                  setActivePetId(BUILTIN_PET_ID);
                  setEnabled(true);
                }}
              >
                {activePetId === BUILTIN_PET_ID ? <T>Active</T> : <T>Use Pet</T>}
              </Button>
            </div>
          </div>

          {/* 本机兼容宠物包 */}
          {localPets.map((pet) => {
            const active = activePetId === pet.id;
            return (
              <div key={pet.id} className={clsx(styles.petCard, active && styles.petCardActive)}>
                <div className={styles.petCardTop}>
                  <span className={styles.petCardName} title={pet.displayName}>
                    {pet.displayName}
                  </span>
                  <span className={styles.petCardSource}>{pet.source}</span>
                </div>
                <div className={styles.petCardDesc}>{pet.description || pet.id}</div>
                <div className={styles.petCardActions}>
                  <Button
                    size="small"
                    variant={active ? "primary" : "secondary"}
                    onClick={() => {
                      setActivePetId(pet.id);
                      setEnabled(true);
                    }}
                  >
                    {active ? <T>Active</T> : <T>Use Pet</T>}
                  </Button>
                  {pet.source === "tangworks" && (
                    <Button size="small" onClick={() => void handleDeleteLocalPet(pet.id)}>
                      <T>Delete</T>
                    </Button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* 在线宠物市场 (codex-pets.net) */}
      <section className={styles.settingsSection}>
        <h3 className={styles.sectionHeading}>
          <T>Pet Marketplace</T> (codex-pets.net)
        </h3>
        <div className={styles.marketSearchRow}>
          <input
            type="search"
            className={styles.marketInput}
            value={marketQuery}
            placeholder={tx("Search codex-pets.net marketplace…")}
            onChange={(e) => setMarketQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void loadMarketplace(marketQuery);
            }}
          />
          <Button
            size="small"
            variant="primary"
            disabled={loadingMarket || !isTauri()}
            onClick={() => void loadMarketplace(marketQuery)}
          >
            {loadingMarket ? <Spinner size={12} /> : <Icon name="search" size={12} />}
            <T>Browse Marketplace</T>
          </Button>
        </div>

        {error && <div className={styles.errorText}>{error}</div>}

        {marketPets.length > 0 && (
          <div className={styles.petGrid}>
            {marketPets.map((item) => {
              const busy = installingId === item.id;
              return (
                <div key={item.id} className={styles.petCard}>
                  <div className={styles.petCardTop}>
                    <span className={styles.petCardName} title={item.displayName}>
                      {item.displayName}
                    </span>
                    <span className={styles.petCardSource}>{item.downloadCount}</span>
                  </div>
                  {item.posterUrl && (
                    <img src={item.posterUrl} alt={item.displayName} className={styles.petPoster} loading="lazy" />
                  )}
                  <div className={styles.petCardDesc}>{item.description || item.ownerName || item.id}</div>
                  <div className={styles.petCardActions}>
                    {item.alreadyInstalled ? (
                      <Button
                        size="small"
                        variant={activePetId === item.id ? "primary" : "secondary"}
                        onClick={() => {
                          setActivePetId(item.id);
                          setEnabled(true);
                        }}
                      >
                        {activePetId === item.id ? <T>Active</T> : <T>Use Pet</T>}
                      </Button>
                    ) : (
                      <Button
                        size="small"
                        variant="primary"
                        disabled={busy}
                        onClick={() => void handleInstallMarketPet(item)}
                      >
                        {busy && <Spinner size={12} />}
                        <T>Install</T>
                      </Button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
