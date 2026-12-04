/**
 * 1:1 复刻 Codeg 桌宠管理与宠物市场（内嵌于「设置 › 插件 › 已安装 › 桌面宠物」与「设置 › 工具 › 桌面宠物」）：
 *  - 顶部双标签页：「我的宠物」⇄「宠物市场 (codex-pets.net)」
 *  - 「我的宠物」：开关/气泡/缩放/重置位置 + 内置锐唐小蓝猫 + 本机 `~/.tangworks/pets` / `~/.codeg/pets` / `~/.codex/pets`
 *    真实精灵图动态缩略预览 + 本地导入 PNG/WebP 精灵图
 *  - 「宠物市场」：切入即自动加载 `codex-pets.net` 在线市场，支持 300ms 防抖搜索、分类筛选、分页与一键下载安装
 */
import { useCallback, useEffect, useRef, useState, type ChangeEvent } from "react";
import clsx from "clsx";
import type { PetMarketplaceItem, PetSummary } from "@/bindings";
import { useTx } from "@/platform/i18n";
import { call, commands, isTauri } from "@/platform/ipc";
import { Button, Checkbox, Icon, Select, Spinner, T } from "@/ui";
import { BuiltinTangCat, PetSprite } from "./PetSprite";
import { BUILTIN_PET_ID, useDesktopPet } from "./store";
import styles from "./DesktopPet.module.css";

type PetSettingsTab = "mine" | "marketplace";

const KIND_VALUES = ["all", "animal", "person", "creature", "object"] as const;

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

  const [tab, setTab] = useState<PetSettingsTab>("mine");
  const [localPets, setLocalPets] = useState<PetSummary[]>([]);
  const [spriteUrls, setSpriteUrls] = useState<Record<string, string>>({});
  const spriteUrlsRef = useRef<Record<string, string>>({});
  const [loadingLocal, setLoadingLocal] = useState(false);

  // 宠物市场（codex-pets.net）状态：打开市场 Tab 自动加载，支持防抖搜索、分类与分页
  const [marketInput, setMarketInput] = useState("");
  const [marketQuery, setMarketQuery] = useState("");
  const [marketKind, setMarketKind] = useState<string>("all");
  const [marketPage, setMarketPage] = useState(1);
  const [marketTotal, setMarketTotal] = useState(0);
  const [marketTotalPages, setMarketTotalPages] = useState(1);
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

      // 异步加载每个已安装宠物的精灵图用于卡片内动态预览
      const pairs = await Promise.all(
        list.map(async (p) => {
          try {
            const asset = await call(commands.petReadSprite(p.id));
            const bin = atob(asset.dataBase64);
            const bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
            const url = URL.createObjectURL(new Blob([bytes], { type: asset.mime }));
            return [p.id, url] as const;
          } catch {
            return null;
          }
        }),
      );
      for (const oldUrl of Object.values(spriteUrlsRef.current)) URL.revokeObjectURL(oldUrl);
      const nextMap: Record<string, string> = {};
      for (const pair of pairs) {
        if (pair) nextMap[pair[0]] = pair[1];
      }
      spriteUrlsRef.current = nextMap;
      setSpriteUrls(nextMap);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoadingLocal(false);
    }
  }, []);

  useEffect(() => {
    queueMicrotask(() => {
      void loadLocalPets();
    });
    return () => {
      for (const url of Object.values(spriteUrlsRef.current)) URL.revokeObjectURL(url);
      spriteUrlsRef.current = {};
    };
  }, [loadLocalPets]);

  // 300ms 搜索防抖
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setMarketQuery(marketInput.trim());
      setMarketPage(1);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [marketInput]);

  const loadMarketplace = useCallback(async (q: string, page: number, kind: string) => {
    if (!isTauri()) return;
    setLoadingMarket(true);
    setError(null);
    try {
      const res = await call(commands.petMarketplaceList(q || null, page, kind === "all" ? null : kind));
      setMarketPets(res.pets);
      setMarketTotal(res.total);
      setMarketTotalPages(Math.max(1, res.totalPages));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoadingMarket(false);
    }
  }, []);

  // 切换到「宠物市场」Tab 或搜索/分类/分页变化时自动加载
  useEffect(() => {
    if (tab !== "marketplace") return;
    queueMicrotask(() => {
      void loadMarketplace(marketQuery, marketPage, marketKind);
    });
  }, [tab, marketQuery, marketPage, marketKind, loadMarketplace]);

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

  const kindLabel = (k: string): string => {
    switch (k) {
      case "animal":
        return tx("Animals");
      case "person":
        return tx("Characters");
      case "creature":
        return tx("Creatures");
      case "object":
        return tx("Objects");
      default:
        return tx("All");
    }
  };

  return (
    <div className={styles.settingsPage}>
      {/* 顶部双标签切换：我的宠物 ⇄ 宠物市场 (codex-pets.net) */}
      <div className={styles.controlRow}>
        <div className={styles.petTabs}>
          <button
            type="button"
            className={clsx(styles.petTabBtn, tab === "mine" && styles.petTabBtnActive)}
            onClick={() => setTab("mine")}
          >
            <T>Installed Pets</T> ({localPets.length + 1})
          </button>
          <button
            type="button"
            className={clsx(styles.petTabBtn, tab === "marketplace" && styles.petTabBtnActive)}
            onClick={() => setTab("marketplace")}
          >
            <T>Pet Marketplace</T> (codex-pets.net)
          </button>
        </div>
        <div className={styles.controlGroup}>
          <Checkbox checked={enabled} onChange={setEnabled} label={tx("Enable Desktop Pet")} />
        </div>
      </div>

      {error && <div className={styles.errorText}>{error}</div>}

      {tab === "mine" ? (
        <>
          {/* 外观与位置配置 */}
          <section className={styles.settingsSection}>
            <div className={styles.controlRow}>
              <Checkbox checked={showBubble} onChange={setShowBubble} label={tx("Show Agent Status Bubble")} />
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
                <Button size="small" onClick={resetPosition}>
                  <T>Reset Pet Position</T>
                </Button>
              </div>
            </div>
          </section>

          {/* 已安装宠物画廊 */}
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
                <Button size="small" variant="primary" onClick={() => setTab("marketplace")}>
                  <Icon name="search" size={12} />
                  <T>Pet Marketplace</T>
                </Button>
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
                  <span className={styles.petCardName}>
                    <T>TangCat</T>
                  </span>
                  <span className={styles.petCardSource}>
                    <T>Built-in</T>
                  </span>
                </div>
                <div className={styles.petPreviewBox}>
                  <BuiltinTangCat state="idle" scale={0.72} label={tx("TangCat")} />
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

              {/* 本机兼容宠物包（带真实动态精灵预览） */}
              {localPets.map((pet) => {
                const active = activePetId === pet.id;
                const previewUrl = spriteUrls[pet.id];
                return (
                  <div key={pet.id} className={clsx(styles.petCard, active && styles.petCardActive)}>
                    <div className={styles.petCardTop}>
                      <span className={styles.petCardName} title={pet.displayName}>
                        {pet.displayName}
                      </span>
                      <span className={styles.petCardSource}>{pet.source}</span>
                    </div>
                    <div className={styles.petPreviewBox}>
                      {previewUrl ? (
                        <PetSprite spritesheetUrl={previewUrl} state="idle" scale={0.48} label={pet.displayName} />
                      ) : (
                        <Spinner size={14} />
                      )}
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
        </>
      ) : (
        /* 在线宠物市场（codex-pets.net）：进入即自动加载 */
        <section className={styles.settingsSection}>
          <div className={styles.marketSearchRow}>
            <input
              type="search"
              className={styles.marketInput}
              value={marketInput}
              placeholder={tx("Search codex-pets.net marketplace…")}
              onChange={(e) => setMarketInput(e.target.value)}
            />
            <Select
              aria-label={tx("Category")}
              value={marketKind}
              options={KIND_VALUES.map((k) => ({ value: k, label: kindLabel(k), verbatim: true }))}
              onChange={(next) => {
                setMarketKind(next);
                setMarketPage(1);
              }}
            />
            <Button
              size="small"
              disabled={loadingMarket || !isTauri()}
              onClick={() => void loadMarketplace(marketQuery, marketPage, marketKind)}
            >
              {loadingMarket ? <Spinner size={12} /> : <Icon name="refresh" size={12} />}
              <T>Refresh</T>
            </Button>
          </div>

          {loadingMarket && marketPets.length === 0 ? (
            <div className={styles.marketLoading}>
              <Spinner size={16} />
              <span>
                <T>Loading pet marketplace…</T>
              </span>
            </div>
          ) : (
            <div className={styles.petGrid}>
              {marketPets.map((item) => {
                const busy = installingId === item.id;
                return (
                  <div key={item.id} className={styles.petCard}>
                    <div className={styles.petCardTop}>
                      <span className={styles.petCardName} title={item.displayName}>
                        {item.displayName}
                      </span>
                      <span className={styles.petCardSource}>
                        ↓ {item.downloadCount} · ♥ {item.likeCount}
                      </span>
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

          {/* 分页栏 */}
          {marketTotalPages > 1 && (
            <div className={styles.controlRow}>
              <span className={styles.sectionSub}>
                {marketPage} / {marketTotalPages} ({marketTotal})
              </span>
              <div className={styles.controlGroup}>
                <Button
                  size="small"
                  disabled={marketPage <= 1 || loadingMarket}
                  onClick={() => setMarketPage((p) => Math.max(1, p - 1))}
                >
                  <T>Previous</T>
                </Button>
                <Button
                  size="small"
                  disabled={marketPage >= marketTotalPages || loadingMarket}
                  onClick={() => setMarketPage((p) => Math.min(marketTotalPages, p + 1))}
                >
                  <T>Next</T>
                </Button>
              </div>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
