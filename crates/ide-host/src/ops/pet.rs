//! 锐唐阁 (TangWorks) 内置「桌面宠物」插件后端（100% 兼容 Codeg / Codex `/pet` 精灵图格式与 `codex-pets.net` 市场）：
//!  - 统一读写 `~/.tangworks/pets/<id>/`（`pet.json` + `spritesheet.webp`）
//!  - 自动发现并兼容读取本机已安装的 `~/.codeg/pets/` 与 `~/.codex/pets/`，零重复下载
//!  - 支持导入自定义 PNG / WebP 精灵图与一键从 `codex-pets.net` 在线市场浏览/下载安装

use std::collections::HashSet;
use std::fs;
use std::io::{Cursor, Read};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::Duration;

use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use ide_command::command;
use ide_core::{IdeError, IdeResult};
use serde::{Deserialize, Serialize};
use specta::Type;

use crate::Host;

const MARKETPLACE_BASE_URL: &str = "https://codex-pets.net";
const MARKETPLACE_URL_PREFIX: &str = "https://codex-pets.net/";
const PET_MANIFEST_FILENAME: &str = "pet.json";
const SPRITESHEET_FILENAME: &str = "spritesheet.webp";
const MAX_SPRITE_BYTES: usize = 16 * 1024 * 1024;
const MAX_DOWNLOAD_BYTES: usize = 32 * 1024 * 1024;

static PET_HTTP_CLIENT: LazyLock<Result<reqwest::Client, String>> = LazyLock::new(|| {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(8))
        .timeout(Duration::from_secs(30))
        .user_agent("tangworks-pet-plugin/1.0")
        .build()
        .map_err(|e| format!("failed to initialize pet HTTP client: {e}"))
});

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PetSummary {
    pub id: String,
    pub display_name: String,
    pub description: Option<String>,
    /// 来源标记："tangworks" | "codeg" | "codex"
    pub source: String,
}

#[derive(Debug, Clone, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PetSpriteAsset {
    pub mime: String,
    pub data_base64: String,
}

#[derive(Debug, Clone, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PetMarketplaceItem {
    pub id: String,
    pub display_name: String,
    pub description: String,
    pub kind: Option<String>,
    pub tags: Vec<String>,
    pub owner_name: Option<String>,
    pub download_count: u32,
    pub like_count: u32,
    pub poster_url: Option<String>,
    pub download_url: String,
    pub already_installed: bool,
}

#[derive(Debug, Clone, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PetMarketplaceResponse {
    pub pets: Vec<PetMarketplaceItem>,
    pub page: u32,
    pub total: u32,
    pub total_pages: u32,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct PetManifestFile {
    id: String,
    display_name: String,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    spritesheet_path: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpstreamMarketplaceResponse {
    #[serde(default)]
    pets: Vec<UpstreamMarketplacePet>,
    #[serde(default = "default_one")]
    page: u32,
    #[serde(default)]
    total: u64,
    #[serde(default = "default_one")]
    total_pages: u32,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpstreamMarketplacePet {
    id: String,
    #[serde(default)]
    display_name: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    kind: Option<String>,
    #[serde(default)]
    tags: Vec<String>,
    #[serde(default)]
    owner_name: Option<String>,
    #[serde(default)]
    download_count: u64,
    #[serde(default)]
    like_count: u64,
    #[serde(default)]
    poster_url: Option<String>,
    #[serde(default)]
    download_url: String,
}

fn default_one() -> u32 {
    1
}

/// 校验宠物 ID，防止路径穿越
fn validate_pet_id(raw: &str) -> IdeResult<String> {
    let id = raw.trim();
    if id.is_empty() || id.len() > 64 {
        return Err(IdeError::invalid("pet id must be 1..=64 characters"));
    }
    if !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_') {
        return Err(IdeError::invalid("pet id may only contain ASCII letters, digits, '-' and '_'"));
    }
    Ok(id.to_string())
}

/// 通过文件魔数识别精灵图格式（支持 PNG 与 WebP）
fn detect_sprite_mime(bytes: &[u8]) -> IdeResult<&'static str> {
    if bytes.len() < 16 {
        return Err(IdeError::invalid("spritesheet file is too small"));
    }
    if bytes.len() > MAX_SPRITE_BYTES {
        return Err(IdeError::invalid("spritesheet exceeds 16 MiB limit"));
    }
    if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        return Ok("image/png");
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Ok("image/webp");
    }
    Err(IdeError::invalid("spritesheet must be a valid PNG or WebP image"))
}

fn tangworks_pets_root() -> IdeResult<PathBuf> {
    let home = dirs::home_dir().ok_or_else(|| IdeError::unavailable("cannot resolve home directory"))?;
    Ok(home.join(".tangworks").join("pets"))
}

/// 按优先级列出所有兼容的宠物仓库目录：TangWorks 自有 → Codeg → Codex
fn all_pet_roots() -> Vec<(&'static str, PathBuf)> {
    let Some(home) = dirs::home_dir() else {
        return Vec::new();
    };
    vec![
        ("tangworks", home.join(".tangworks").join("pets")),
        ("codeg", home.join(".codeg").join("pets")),
        ("codex", home.join(".codex").join("pets")),
    ]
}

fn read_pet_dir(dir: &Path, source: &str) -> Option<(PetSummary, PathBuf)> {
    let manifest_path = dir.join(PET_MANIFEST_FILENAME);
    let raw = fs::read_to_string(&manifest_path).ok()?;
    let manifest: PetManifestFile = serde_json::from_str(&raw).ok()?;
    let id = validate_pet_id(&manifest.id).ok()?;

    // 兼容 spritesheet.webp 与 spritesheet.png
    let mut sprite_path = dir.join(SPRITESHEET_FILENAME);
    if !sprite_path.is_file() {
        if let Some(rel) = manifest.spritesheet_path.as_deref() {
            let candidate = dir.join(rel);
            if candidate.is_file() {
                sprite_path = candidate;
            }
        }
    }
    if !sprite_path.is_file() {
        let png = dir.join("spritesheet.png");
        if png.is_file() {
            sprite_path = png;
        }
    }
    if !sprite_path.is_file() {
        return None;
    }

    let summary = PetSummary {
        id,
        display_name: if manifest.display_name.trim().is_empty() { manifest.id } else { manifest.display_name },
        description: manifest.description,
        source: source.to_string(),
    };
    Some((summary, sprite_path))
}

fn scan_all_local_pets() -> Vec<(PetSummary, PathBuf)> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for (source, root) in all_pet_roots() {
        let Ok(entries) = fs::read_dir(&root) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            if let Some((summary, sprite)) = read_pet_dir(&path, source) {
                if seen.insert(summary.id.clone()) {
                    out.push((summary, sprite));
                }
            }
        }
    }
    out.sort_by(|a, b| a.0.display_name.to_lowercase().cmp(&b.0.display_name.to_lowercase()));
    out
}

/// 列出本机所有已安装的宠物（自动合并 `~/.tangworks/pets`、`~/.codeg/pets`、`~/.codex/pets`）
#[command(trust = always)]
pub async fn pet_list(host: &Host) -> IdeResult<Vec<PetSummary>> {
    host.blocking(|| Ok(scan_all_local_pets().into_iter().map(|(s, _)| s).collect())).await
}

/// 读取指定宠物的精灵图（返回 Base64 + MIME，前端直接转 ObjectURL 供帧动画渲染）
#[command(trust = always)]
pub async fn pet_read_sprite(host: &Host, id: String) -> IdeResult<PetSpriteAsset> {
    let id = validate_pet_id(&id)?;
    host.blocking(move || {
        let sprite_path = scan_all_local_pets()
            .into_iter()
            .find(|(s, _)| s.id == id)
            .map(|(_, p)| p)
            .ok_or_else(|| IdeError::not_found(format!("pet '{id}' not found")))?;
        let bytes = fs::read(&sprite_path).map_err(|e| IdeError::internal(format!("failed to read sprite: {e}")))?;
        let mime = detect_sprite_mime(&bytes)?;
        Ok(PetSpriteAsset { mime: mime.to_string(), data_base64: BASE64.encode(&bytes) })
    })
    .await
}

/// 导入本地自定义精灵图宠物（支持 PNG / WebP，存入 `~/.tangworks/pets/<id>/`）
#[command(trust = always)]
pub async fn pet_add(
    host: &Host,
    id: String,
    display_name: String,
    description: Option<String>,
    spritesheet_base64: String,
) -> IdeResult<PetSummary> {
    let id = validate_pet_id(&id)?;
    let display_name = display_name.trim().to_string();
    if display_name.is_empty() {
        return Err(IdeError::invalid("displayName cannot be empty"));
    }
    host.blocking(move || {
        let stripped = spritesheet_base64.split_once(',').map(|(_, rest)| rest).unwrap_or(&spritesheet_base64).trim();
        let bytes =
            BASE64.decode(stripped).map_err(|e| IdeError::invalid(format!("invalid base64 spritesheet: {e}")))?;
        let _mime = detect_sprite_mime(&bytes)?;

        let root = tangworks_pets_root()?;
        let dir = root.join(&id);
        fs::create_dir_all(&dir).map_err(|e| IdeError::internal(format!("failed to create pet dir: {e}")))?;
        fs::write(dir.join(SPRITESHEET_FILENAME), &bytes)
            .map_err(|e| IdeError::internal(format!("failed to write spritesheet: {e}")))?;
        let manifest = PetManifestFile {
            id: id.clone(),
            display_name: display_name.clone(),
            description: description.clone(),
            spritesheet_path: Some(SPRITESHEET_FILENAME.to_string()),
        };
        let json = serde_json::to_string_pretty(&manifest)
            .map_err(|e| IdeError::internal(format!("failed to serialize pet.json: {e}")))?;
        fs::write(dir.join(PET_MANIFEST_FILENAME), json)
            .map_err(|e| IdeError::internal(format!("failed to write pet.json: {e}")))?;
        Ok(PetSummary { id, display_name, description, source: "tangworks".to_string() })
    })
    .await
}

/// 删除 `~/.tangworks/pets/<id>` 下已安装的宠物
#[command(trust = always)]
pub async fn pet_delete(host: &Host, id: String) -> IdeResult<()> {
    let id = validate_pet_id(&id)?;
    host.blocking(move || {
        let dir = tangworks_pets_root()?.join(&id);
        if dir.is_dir() {
            fs::remove_dir_all(&dir).map_err(|e| IdeError::internal(format!("failed to remove pet: {e}")))?;
        }
        Ok(())
    })
    .await
}

/// 浏览 `codex-pets.net` 在线宠物市场（自动标注本地是否已安装）
#[command(trust = always)]
pub async fn pet_marketplace_list(
    host: &Host,
    q: Option<String>,
    page: Option<u32>,
    kind: Option<String>,
) -> IdeResult<PetMarketplaceResponse> {
    let client = PET_HTTP_CLIENT.as_ref().map_err(|e| IdeError::unavailable(e.clone()))?;
    let mut url = url::Url::parse(&format!("{MARKETPLACE_BASE_URL}/api/pets"))
        .map_err(|e| IdeError::internal(format!("invalid marketplace url: {e}")))?;
    {
        let mut pairs = url.query_pairs_mut();
        pairs.append_pair("page", &page.unwrap_or(1).max(1).to_string());
        pairs.append_pair("pageSize", "18");
        if let Some(q) = q.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            pairs.append_pair("q", q);
        }
        if let Some(kind) = kind.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            pairs.append_pair("kind", kind);
        }
    }

    let resp = client
        .get(url)
        .send()
        .await
        .map_err(|e| IdeError::unavailable(format!("failed to query codex-pets.net: {e}")))?;
    if !resp.status().is_success() {
        return Err(IdeError::unavailable(format!("pet marketplace returned HTTP {}", resp.status())));
    }
    let upstream: UpstreamMarketplaceResponse =
        resp.json().await.map_err(|e| IdeError::internal(format!("failed to parse marketplace response: {e}")))?;

    let installed_ids: HashSet<String> =
        host.blocking(|| Ok(scan_all_local_pets().into_iter().map(|(s, _)| s.id).collect())).await?;

    let pets = upstream
        .pets
        .into_iter()
        .map(|p| {
            let poster_url = p.poster_url.map(|u| {
                if u.starts_with("http://") || u.starts_with("https://") {
                    u
                } else {
                    format!("{MARKETPLACE_BASE_URL}/{}", u.trim_start_matches('/'))
                }
            });
            let download_url = if p.download_url.starts_with("http://") || p.download_url.starts_with("https://") {
                p.download_url
            } else if p.download_url.is_empty() {
                format!("{MARKETPLACE_BASE_URL}/api/pets/{}/download", p.id)
            } else {
                format!("{MARKETPLACE_BASE_URL}/{}", p.download_url.trim_start_matches('/'))
            };
            let already_installed = installed_ids.contains(&p.id);
            PetMarketplaceItem {
                display_name: if p.display_name.trim().is_empty() { p.id.clone() } else { p.display_name },
                id: p.id,
                description: p.description,
                kind: p.kind,
                tags: p.tags,
                owner_name: p.owner_name,
                download_count: u32::try_from(p.download_count).unwrap_or(u32::MAX),
                like_count: u32::try_from(p.like_count).unwrap_or(u32::MAX),
                poster_url,
                download_url,
                already_installed,
            }
        })
        .collect();

    Ok(PetMarketplaceResponse {
        pets,
        page: upstream.page,
        total: u32::try_from(upstream.total).unwrap_or(u32::MAX),
        total_pages: upstream.total_pages.max(1),
    })
}

/// 一键从 `codex-pets.net` 下载 zip 包并解压安装到 `~/.tangworks/pets/<id>/`
#[command(trust = always)]
pub async fn pet_marketplace_install(host: &Host, id: String, download_url: String) -> IdeResult<PetSummary> {
    let id = validate_pet_id(&id)?;
    if !download_url.starts_with(MARKETPLACE_URL_PREFIX) {
        return Err(IdeError::invalid("downloadUrl must point to https://codex-pets.net/"));
    }
    let client = PET_HTTP_CLIENT.as_ref().map_err(|e| IdeError::unavailable(e.clone()))?;
    let resp = client
        .get(&download_url)
        .send()
        .await
        .map_err(|e| IdeError::unavailable(format!("failed to download pet package: {e}")))?;
    if !resp.status().is_success() {
        return Err(IdeError::unavailable(format!("download failed with HTTP {}", resp.status())));
    }
    let bytes = resp.bytes().await.map_err(|e| IdeError::unavailable(format!("failed to read pet archive: {e}")))?;
    if bytes.len() > MAX_DOWNLOAD_BYTES {
        return Err(IdeError::invalid("pet archive exceeds 32 MiB limit"));
    }

    host.blocking(move || {
        let mut archive = zip::ZipArchive::new(Cursor::new(bytes.as_ref()))
            .map_err(|e| IdeError::invalid(format!("invalid pet zip archive: {e}")))?;
        let mut manifest_raw: Option<String> = None;
        let mut sprite_bytes: Option<Vec<u8>> = None;

        for idx in 0..archive.len() {
            let file =
                archive.by_index(idx).map_err(|e| IdeError::invalid(format!("failed to inspect zip entry: {e}")))?;
            if file.is_dir() {
                continue;
            }
            let name = file
                .enclosed_name()
                .and_then(|p| p.file_name().map(|n| n.to_string_lossy().into_owned()))
                .unwrap_or_default();
            if name == PET_MANIFEST_FILENAME {
                let mut s = String::new();
                file.take(64 * 1024)
                    .read_to_string(&mut s)
                    .map_err(|e| IdeError::invalid(format!("failed to read pet.json: {e}")))?;
                manifest_raw = Some(s);
            } else if name == SPRITESHEET_FILENAME || name == "spritesheet.png" {
                let mut buf = Vec::new();
                file.take((MAX_SPRITE_BYTES + 1) as u64)
                    .read_to_end(&mut buf)
                    .map_err(|e| IdeError::invalid(format!("failed to read spritesheet: {e}")))?;
                let _ = detect_sprite_mime(&buf)?;
                sprite_bytes = Some(buf);
            }
        }

        let sprite = sprite_bytes.ok_or_else(|| IdeError::invalid("pet package does not contain a spritesheet"))?;
        let parsed_manifest: Option<PetManifestFile> =
            manifest_raw.as_deref().and_then(|raw| serde_json::from_str(raw).ok());
        let display_name = parsed_manifest
            .as_ref()
            .map(|m| m.display_name.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| id.clone());
        let description = parsed_manifest.and_then(|m| m.description);

        let dir = tangworks_pets_root()?.join(&id);
        fs::create_dir_all(&dir).map_err(|e| IdeError::internal(format!("failed to create pet directory: {e}")))?;
        fs::write(dir.join(SPRITESHEET_FILENAME), &sprite)
            .map_err(|e| IdeError::internal(format!("failed to write spritesheet: {e}")))?;
        let saved_manifest = PetManifestFile {
            id: id.clone(),
            display_name: display_name.clone(),
            description: description.clone(),
            spritesheet_path: Some(SPRITESHEET_FILENAME.to_string()),
        };
        let manifest_json = serde_json::to_string_pretty(&saved_manifest)
            .map_err(|e| IdeError::internal(format!("failed to serialize pet.json: {e}")))?;
        fs::write(dir.join(PET_MANIFEST_FILENAME), manifest_json)
            .map_err(|e| IdeError::internal(format!("failed to write pet.json: {e}")))?;

        Ok(PetSummary { id, display_name, description, source: "tangworks".to_string() })
    })
    .await
}

ide_command::domain!(
    pet:
    pet_list,
    pet_read_sprite,
    pet_add,
    pet_delete,
    pet_marketplace_list,
    pet_marketplace_install,
);
