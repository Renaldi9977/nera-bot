# Nera — WhatsApp AI Bot

Bot WhatsApp berbasis Node.js yang ditenagai **Baileys** (koneksi WA) dan **Ollama** (AI lokal).
Dibangun di atas dua pilar utama: **Personality Engine** dan **Memory Engine**.

---

## Prasyarat

| Kebutuhan | Versi |
|---|---|
| Node.js | ≥ 18.0.0 |
| Ollama | Berjalan di `localhost:11434` |
| Model Ollama | Minimal 1 model ter-install |

Install Ollama: https://ollama.com  
Contoh pull model: `ollama pull llama3`

---

## Instalasi

```bash
# 1. Clone / extract project
cd nera-bot

# 2. Install dependencies
npm install

# 3. Buat file .env dari contoh
cp .env.example .env

# 4. Edit .env sesuai kebutuhan (minimal cek OWNER_NUMBER & BOT_NUMBER)
nano .env
```

---

## Konfigurasi `.env`

```env
OWNER_NUMBER=6285824076369   # Nomor HP owner (tanpa +)
BOT_NUMBER=6287864595915     # Nomor HP yang akan jadi bot
OWNER_NAME=Ren
BOT_NAME=Nera

OLLAMA_BASE_URL=http://localhost:11434
OLLAMA_MODEL=                # Kosongkan untuk interactive selection saat startup
OLLAMA_TIMEOUT=60000
OLLAMA_CONCURRENCY=3

DATA_DIR=./data
LOG_LEVEL=info
```

---

## Menjalankan Bot

```bash
npm start
```

### Alur Startup (Pertama Kali)

```
1. Memory Engine init     → buat tabel SQLite di ./data/memory.db
2. Personality Engine     → load profil dari ./data/personality.json
3. Ollama init            → cek server → list model → pilih model → test prompt
4. WhatsApp connect       → load session dari ./auth/
   ↓ (jika belum punya session)
   Tampil PAIRING CODE di terminal
   Buka WA → Settings → Linked Devices → Link with phone number → masukkan code
   ↓ (setelah berhasil)
5. Owner resolution       → onWhatsApp() validasi ke server WA
6. Handler aktif          → bot siap terima pesan
```

### Alur Startup (Session Sudah Ada)

```
1-3. Sama seperti di atas
4.   WhatsApp connect → session dimuat otomatis → langsung open
5-6. Owner resolve → handler aktif → READY
```

---

## Struktur Folder

```
nera-bot/
├── src/
│   ├── index.js                  ← Entry point & startup orchestrator
│   ├── config.js                 ← Central config (semua env di sini)
│   │
│   ├── core/
│   │   ├── connection.js         ← Baileys socket, pairing, reconnect
│   │   ├── ownerAuth.js          ← Validasi owner via onWhatsApp()
│   │   ├── ollamaClient.js       ← HTTP client Ollama + queue
│   │   ├── eventBus.js           ← Central event emitter
│   │   ├── promptComposer.js     ← Bangun prompt dari Personality + Memory
│   │   └── messageHandler.js    ← Route pesan, command dispatch, AI pipeline
│   │
│   ├── engines/
│   │   ├── personalityEngine.js  ← PILAR 1: behavior policy system
│   │   └── memoryEngine.js       ← PILAR 2: three-layer memory system
│   │
│   └── utils/
│       ├── logger.js             ← Pino logger singleton
│       └── jidUtils.js          ← Normalisasi JID WhatsApp
│
├── auth/                         ← Session WA (auto-generated, jangan di-git)
├── data/                         ← memory.db + personality.json (auto-generated)
├── .env                          ← Konfigurasi lokal
├── .env.example
└── package.json
```

---

## Arsitektur Sistem

```
┌─────────────────────────────────────────────────────────┐
│                     PERSONALITY ENGINE                   │
│   (behavior policy: tone, language, emoji, reply mode)  │
├─────────────────────────────────────────────────────────┤
│                      MEMORY ENGINE                       │
│   Short-term │ Long-term │ Behavioral Log               │
└────────────────────────┬────────────────────────────────┘
                         │  semua modul tunduk ke dua pilar ini
         ┌───────────────┼───────────────┐
         ▼               ▼               ▼
   [Connection]   [MessageHandler]   [PromptComposer]
   [OwnerAuth]    [CommandRouter]    [OllamaClient]
         │               │               │
         └───────────────┴───────────────┘
                         │
                    [EventBus]
                    (loose coupling)
```

---

## Command yang Tersedia

| Command | Akses | Fungsi |
|---|---|---|
| `/ping` | Semua | Cek bot aktif |
| `/status` | Semua | Info sistem & model |
| `/help` | Semua | Daftar command |
| `/kepribadian` | Semua | Lihat profil kepribadian aktif |
| `/kepribadian list` | Semua | Semua parameter yang bisa diubah |
| `/kepribadian set <param> <nilai>` | Semua | Ubah kepribadian chat ini |
| `/kepribadian set <param> <nilai> global` | Owner | Ubah kepribadian global |
| `/kepribadian reset` | Owner | Reset ke default |
| `/ingat <key> <nilai>` | Semua | Simpan fakta ke memori |
| `/lupa <key>` | Semua | Hapus fakta dari memori |
| `/reset` | Semua | Reset konteks percakapan |
| `/memory` | Owner | Statistik Memory Engine |

---

## Personality Engine — Parameter

Semua parameter bisa diubah via `/kepribadian set`:

| Parameter | Range | Default | Fungsi |
|---|---|---|---|
| `verbosity_level` | 1-10 | 5 | Panjang jawaban |
| `formality_level` | 1-10 | 4 | Tingkat formalitas |
| `humor_level` | 1-10 | 6 | Tingkat humor |
| `sarcasm_level` | 1-10 | 2 | Tingkat sarkasme |
| `slang_level` | 1-10 | 5 | Penggunaan bahasa gaul |
| `default_language` | `id`/`en`/`mixed` | `id` | Bahasa default |
| `emoji_rate` | 0-10 | 5 | Frekuensi emoji |
| `auto_reply_mode` | `always`/`smart`/`mentions_only`/`off` | `smart` | Mode balas otomatis |
| `ask_back_threshold` | 1-10 | 6 | Kapan bot balik bertanya |
| `reply_delay_style` | `instant`/`natural`/`slow` | `natural` | Gaya delay balasan |
| `confirmation_bias_guard` | 1-10 | 6 | Seberapa kritis bot |
| `conflict_style` | `avoidant`/`diplomatic`/`assertive`/`direct` | `diplomatic` | Gaya konflik |
| `strictness_level` | 1-10 | 5 | Keketatan jawaban |
| `politeness_level` | 1-10 | 7 | Tingkat kesopanan |
| ... | | | + 10 parameter lainnya |

---

## Memory Engine — Tiga Layer

```
Layer 1: SHORT-TERM MEMORY (RAM, TTL 30 menit)
  → Konteks percakapan aktif per chat
  → Sliding window 20 pesan terakhir
  → Auto-expire jika tidak ada aktivitas

Layer 2: LONG-TERM MEMORY (SQLite)
  → Fakta & preferensi stabil
  → Profil user & chat
  → Diisi via /ingat atau otomatis

Layer 3: BEHAVIORAL LOG (SQLite, append-only)
  → Event stream: pesan, command, reply, error, keputusan
  → Retention 90 hari, auto-prune
  → Basis untuk analisis pola
```

---

## Menambah Fitur Baru

Setiap fitur baru **wajib** mengikuti hierarki sistem:

```javascript
async function featureBaru(chatId, userId, input) {
  // 1. Ambil behavior policy dari Personality Engine
  const policy = personalityEngine.getBehaviorPolicy(chatId);

  // 2. Ambil konteks relevan dari Memory Engine
  const context = memoryEngine.retrieveContext(chatId, userId);

  // 3. Lakukan logika fitur (dipengaruhi policy & context)
  const result = await doSomething(input, policy, context);

  // 4. Tulis outcome ke Memory Engine
  memoryEngine.logEvent({
    type: 'decision', chatJid: chatId, userJid: userId,
    content: result, metadata: { feature: 'nama_fitur', outcome: 'success' },
  });

  return result;
}
```

---

## Troubleshooting

**Bot tidak bisa konek Ollama**
```bash
# Pastikan Ollama berjalan
ollama serve
# Cek model tersedia
ollama list
```

**Pairing code tidak muncul**
- Pastikan `BOT_NUMBER` di `.env` benar (format: 628xxx tanpa +)
- Hapus folder `auth/` lalu restart

**Session expired / logged out**
- Bot otomatis clear auth dan minta pairing ulang
- Tidak perlu intervensi manual

**Owner tidak dikenali**
- Pastikan `OWNER_NUMBER` di `.env` benar
- Nomor harus terdaftar di WhatsApp
- Cek log: `[OwnerAuth] Owner resolved`
