<p align="center">
  <img src="src-tauri/icons/source/tangworks-mark.svg" alt="TangWorks" height="72">
</p>

<h1 align="center">TangWorks · 锐唐阁</h1>

<p align="center">
  Rust ve Tauri 2 ile geliştirilmiş yeni nesil semantik farkındalıklı çoklu ajan çalışma tezgâhı ve hafif masaüstü IDE
</p>

<p align="center">
  <a href="README.md">简体中文</a> · <a href="README.en.md">English</a> · <b>Türkçe</b>
</p>

<p align="center">
  <a href="#temel-özellikler">Temel Özellikler</a>
  &nbsp;·&nbsp;
  <a href="#desteklenen-ajanlar">Desteklenen Ajanlar</a>
  &nbsp;·&nbsp;
  <a href="#hızlı-başlangıç">Hızlı Başlangıç</a>
  &nbsp;·&nbsp;
  <a href="#proje-yapısı">Proje Yapısı</a>
  &nbsp;·&nbsp;
  <a href="#lisans">Lisans</a>
</p>

---

**TangWorks**, profesyonel masaüstü IDE'lerin derin kod analizi yeteneklerini (LSP, AST, hata ayıklayıcı, Git worktree, terminal, veritabanı ve HTTP istemcisi) çoklu ajan işbirliği tezgâhı ile birleştirir. Yerel Rust çekirdeği ve hafif editör mimarisi sayesinde saniyeler içinde düşük bellek tüketimiyle açılır; 20'den fazla önde gelen AI kodlama ajanının IDE'nin kod içgörülerini ve mühendislik araçlarını paylaşmasını sağlar.

## Temel Özellikler

### 1. Çoklu Ajan İşbirliği Tezgâhı

- **20+ Ajan Desteği**: ACP (Agent Client Protocol) ve yönetilen adaptörler üzerinden yerleşik ve özel ACP ajanlarını destekler; isteğe bağlı otomatik kurulum, sürüm kontrolü, ortam değişkeni yapılandırması ve sürükle-bırak sıralama sunar.
- **Asenkron Çoklu Ajan Delegasyonu ve Yan Sorular**: `@` ile farklı ajanları veya geçmiş oturumları etiketleyin, arka planda eşzamanlı delegasyonlar çalıştırın, boşta bekleyen alt ajanları yeniden kullanın, kademeli oturum çekmecelerini inceleyin ve bağımsız yan soru oturumları açın.
- **Projeler Arası Oturum Yönetimi ve Tam Metin Arama**: SQLite WAL + FTS5 tam metin dizini (`⌘K` / `Ctrl+K`), Birleşik Çalışma Alanları (Linked Workspaces), ayrı Sabitlenenler bölümü, renk etiketleri, geri dönüştürülebilir silme, projeler arası taşıma ve hızlı şablonlar.
- **Çoklu Sekme ve Uzun Oturum Optimizasyonu**: Tek/çok satırlı sekme çubuğu, sabit genişlik/tam ad geçişi, sayfalı geçmiş yükleme, kaydırma konumu geri yükleme, tur bazlı değişen dosya farkları (Per-Turn Diff) ve Markdown / HTML / PNG dışa aktarma.

### 2. Hafif Masaüstü IDE Çekirdeği

- **Çift Mod Geçişi**: **Çalışma Tezgâhı Modu** (çoklu ajan kontrol merkezi) ile **Editör Modu** (tam özellikli IDE) arasında tek tıkla geçiş yapın ve bağımsız editör pencereleri açın.
- **60+ Dil ve Derin Semantik Analiz**: CodeMirror 6 + Lezer editörü ve çok dilli LSP entegrasyonu ile tamamlama, tanıma gitme, kullanımları bulma, tanılama, yeniden düzenleme ve genel arama.
- **Eksiksiz Mühendislik Araç Zinciri**: Dahili DAP hata ayıklayıcı, Git ve çoklu worktree dal geçişi, yerleşik xterm terminali, veritabanı istemcisi, HTTP istemcisi ve WebAssembly (WIT) korumalı eklenti sistemi.
- **Yerleşik MCP Ekosistemi**: `tangtools` ve işbirliği MCP sunucuları üzerinden proje derleme, canlı tanılama, çalıştırma yapılandırmaları, oturum sorgulama ve ajanlar arası işbirliğini doğrudan ajanlara sunar.

### 3. Zengin İçerik ve Masaüstü Arkadaşı

- **Zengin Görsel Çıktı**: Markdown, sözdizimi vurgulama, Mermaid, PlantUML, Graphviz (DOT), Recharts veri grafikleri ve `json-render` yapılandırılmış kartlar için yerel destek.
- **Çoklu Platform ve Uzaktan Geliştirme**: Windows, macOS ve Linux yerel masaüstü uygulamaları, ayrıca yerleşik web sunucusu ve uzaktan geliştirme modu.
- **Oturum Farkındalıklı Masaüstü Evcil Hayvanı**: Çalışan, girdi bekleyen veya okunmamış hatalı oturumları gerçek zamanlı yansıtan isteğe bağlı şeffaf üst pencere; tıklayarak doğrudan ilgili oturuma odaklanın.

## Desteklenen Ajanlar

TangWorks varsayılan olarak 20 popüler kodlama ajanı yapılandırmasıyla gelir ve ACP Registry veya özel JSON üzerinden genişletilebilir:

| Ajan                   | Tür                          | Ajan                 | Tür                          |
| :--------------------- | :--------------------------- | :------------------- | :--------------------------- |
| **Claude Code**        | ACP Adaptörü (yönetilen npm) | **Grok**             | Yerel ACP (yönetilen npm)    |
| **Codex CLI**          | ACP Adaptörü (yönetilen npm) | **Cursor**           | Yerel ACP (ikili)            |
| **Google Antigravity** | Yerel ACP (ikili)            | **DeepSeek Harness** | Yerel ACP (yönetilen npm)    |
| **Gemini CLI**         | Yerel ACP (yönetilen npm)    | **Qoder**            | Yerel ACP (yönetilen npm)    |
| **OpenCode**           | Yerel ACP (ikili)            | **Kiro CLI**         | Yerel ACP (sistem CLI)       |
| **OpenClaw**           | Yerel ACP (yönetilen npm)    | **ZCode**            | ACP Adaptörü (yönetilen npm) |
| **Cline**              | Yerel ACP (yönetilen npm)    | **TRAE CLI**         | Yerel ACP (sistem CLI)       |
| **Hermes Agent**       | Yerel ACP (yönetilen npm)    | **Command Code**     | Yerel ACP (yönetilen npm)    |
| **CodeBuddy**          | Yerel ACP (yönetilen npm)    | **MiniMax Code**     | Yerel ACP (sistem CLI)       |
| **Kimi Code**          | Yerel ACP (yönetilen npm)    | **Pi**               | Yerel ACP (yönetilen npm)    |

## Hızlı Başlangıç

### Gereksinimler

- **Node.js**: `22.22.2` veya üzeri (22.x serisi)
- **pnpm**: `package.json` ile uyumlu sürüm
- **Rust**: En son kararlı araç zinciri (`cargo`, `rustfmt`, `clippy`)
- Platforma özgü Tauri 2 yerel derleme araçları (Windows için MSVC Build Tools & WebView2; macOS için Xcode Command Line Tools)

### Yerel Geliştirme ve Derleme

```bash
# 1. Ön yüz bağımlılıklarını yükleyin
pnpm install

# 2. Masaüstü geliştirme modunu başlatın (worktree port izolasyonu ve HMR destekli)
pnpm tauri dev

# 3. Ön yüz tip kontrolü ve derleme
pnpm typecheck
pnpm build

# 4. Testleri çalıştırın
pnpm test
cargo test --workspace
```

> Rust tarafındaki IPC tiplerini değiştirdikten sonra `src/bindings.ts` dosyasını yeniden oluşturmak için `pnpm gen:bindings` komutunu çalıştırın.

## Proje Yapısı

```text
TangWorks/
├── crates/               # Rust arka uç çalışma alanı (ide-core, ide-agent, ide-host, ide-mcp, ide-lsp, ide-dap, ide-vcs vb.)
├── src-tauri/            # Tauri 2 masaüstü kabuğu, komut bağlayıcıları ve kurulum yapılandırması
├── src/                  # React 19 + TypeScript + Vite ön yüz çalışma tezgâhı ve editör arayüzü
│   ├── features/tangworks/ # Çalışma tezgâhı, kenar çubuğu, oturum ayrıntıları, FTS arama ve içe aktarma
│   ├── features/agents/    # Ajan orkestrasyonu, zengin içerik, mesaj akışı, SDK yönetimi ve dışa aktarma
│   ├── features/desktop-pet/ # Bağımsız şeffaf masaüstü evcil hayvanı ve pencereler arası durum senkronizasyonu
│   ├── editor/             # CodeMirror 6 editör çekirdeği ve çok dilli destek
│   ├── platform/           # IPC, klavye kısayolları, uluslararasılaştırma ve genel durum
│   └── ui/                 # Tasarım sistemi bileşenleri ve simgeler
├── languages/            # Dil algılama, yorum ve LSP/DAP tanımları (TOML)
├── plugins/              # Örnek ve yerleşik WASM eklentileri
├── wit/                  # WebAssembly eklenti arayüz tanımları (WIT)
└── docs/                 # Mimari ve tasarım belgeleri
```

## İlgili Belgeler

- [TangWorks Mimari ve Ürün Tasarımı](docs/TANGWORKS_DESIGN.md)
- [Agent SDK Yapılandırma ve Otomatik Kurulum Tasarımı](docs/AGENT_SDK_PARITY_DESIGN.md)
- [Katkıda Bulunan Rehberi](AGENTS.md)

## Kaynak Projeler ve Açık Kaynak Uyumluluğu

**TangWorks**, aşağıdaki **Apache-2.0** lisanslı açık kaynak projeler temel alınarak kapsamlı biçimde geliştirilmiş ve yeniden yapılandırılmış bağımsız bir türev projedir:

- **[OpenIDEA](https://github.com/l0ng-ai/openidea)** (Apache-2.0): Rust + Tauri 2 + CodeMirror 6 masaüstü IDE çekirdeğini, çok dilli LSP/DAP/derleme/veritabanı/HTTP motorlarını ve eklenti temelini sağlamıştır.
- **[Codeg](https://github.com/spacering-net/codeg)** (Apache-2.0): Çoklu ajan işbirliği tezgâhı, 20+ ajan ACP matrisi, asenkron delegasyon, projeler arası oturum yönetimi ve zengin içerik işleme özellikleri için temel tasarım referansı olmuştur.

> **Sorumluluk Reddi ve Ticari Markalar**: Bu proje Apache License 2.0 Bölüm 4 ve Bölüm 6 hükümlerine uygundur. TangWorks bağımsız bir açık kaynak projesidir; OpenIDEA, Codeg, JetBrains s.r.o. veya herhangi bir üçüncü taraf yapay zekâ model/ajan sağlayıcısı ile bağlantılı değildir veya bunlar tarafından desteklenmez. Tüm ticari markalar ve ürün adları ilgili hak sahiplerine aittir.

## Lisans

Bu proje [Apache-2.0](LICENSE) lisansı ile lisanslanmıştır. Üst proje telif bildirimleri için [`NOTICE`](NOTICE), yerleşik üçüncü taraf bileşen lisansları için [`THIRD_PARTY_LICENSES.md`](THIRD_PARTY_LICENSES.md) dosyasına bakın.
