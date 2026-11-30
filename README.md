# ♠ Blackjack

Jetonla oynanan, **gerçek para içermeyen** çok oyunculu blackjack. Bota karşı tek kişilik mod ve 5 kişilik online masalar var.

**Canlı demo:** https://blackjack95.onrender.com

> Ücretsiz barındırma kullanıldığı için site bir süre kullanılmazsa uyur, ilk açılış yaklaşık 1 dakika sürebilir.

## Ekran görüntüleri

| Ana sayfa | Bota karşı |
|---|---|
| ![Ana sayfa](docs/screenshots/ana-sayfa.png) | ![Bota karşı](docs/screenshots/bota-karsi.png) |

| Online masa | İstatistikler |
|---|---|
| ![Online masa](docs/screenshots/online-masa.png) | ![İstatistikler](docs/screenshots/istatistikler.png) |

| Tema | Giriş |
|---|---|
| ![Tema](docs/screenshots/tema.png) | ![Giriş](docs/screenshots/giris.png) |

## Özellikler

- Kullanıcı adı ve şifre ile kayıt / giriş
- **Bota karşı mod:** hit, stand, double, split (en fazla 4 el), blackjack 3:2 öder, krupiye 17'de durur
- **Online masalar:** 4 masa, her masada 5 koltuk. Herkes aynı krupiyeye karşı oynar, hamleler sırayla yapılır, ekran canlı güncellenir
- **İstatistikler:** oynanan, kazanılan, kaybedilen, beraberlik ve kazanma oranı
- **Kişiselleştirilebilir tema:** hazır temalar veya kendi seçtiğin renkler (hesaba kaydedilir)
- **Liderlik tablosu, günlük 1000 jeton, masa sohbeti**
- **Ses efektleri:** kart, jeton, kazanma/kaybetme, sıra bildirimi. Dosya yok, sesler Web Audio ile üretilir; tek tuşla kapatılır
- Jetonlar, istatistikler ve tema sunucuda tutulur, her cihazda aynıdır

## Teknik detaylar

- **Altyapı:** Node.js, saf JavaScript arayüz, SQLite (yerelde, `node:sqlite`) ve Postgres (canlıda, `pg`)
- **Canlı güncelleme:** Server-Sent Events (SSE)
- **Oyun mantığı sunucuda:** kartları ve sonuçları sunucu belirler. Krupiyenin kapalı kartı tur bitene kadar tarayıcıya gönderilmez
- **Güvenlik:** şifreler `scrypt` ile hash'lenir, oturum çerezi HttpOnly, hatalı girişlerde geçici kilit, Content-Security-Policy ve CSRF savunması
- **Jeton güvenliği:** online masada yapılan bahisler tur bitene kadar veritabanında "emanet" tutulur. Sunucu tur ortasında kapanırsa açılışta otomatik iade edilir
- **Testler:** oyun kuralları, masa mantığı, API ve güvenlik için otomatik testler (`node --test`)

## Çalıştırma

Gereksinim: [Node.js](https://nodejs.org) 22.13 veya üstü.

```bash
node server/server.js
```

Ardından tarayıcıda `http://localhost:3000` adresini aç. Windows'ta `baslat.bat` dosyası aynı işi çift tıkla yapar.

Testler için:

```bash
node --test
```

## Canlıya alma

`render.yaml` ile [Render](https://render.com) üzerinde, veritabanı olarak [Neon](https://neon.tech) Postgres ile çalışır. `DATABASE_URL` ortam değişkeni verilirse Postgres, verilmezse yerel SQLite kullanılır. Sağlık kontrolü: `/healthz`.

Testler Postgres üzerinde de çalışır: `BJ_TEST_DB=pg node --test`

## Klasör yapısı

| Yol | Açıklama |
|---|---|
| `public/` | Tarayıcı tarafı (HTML, CSS, JS) |
| `public/js/engine.js` | Oyun kuralları. Sunucu ve testler de kullanır |
| `server/server.js` | HTTP sunucusu ve API |
| `server/table.js` | Online masalar (koltuklar, bahis, sıra, krupiye, ödemeler) |
| `server/botgame.js` | Bota karşı oyun |
| `server/db.js`, `server/pgdb.js` | Veritabanı katmanı (SQLite / Postgres, aynı arayüz) |
| `server/auth.js` | Şifre ve oturum işlemleri |
| `test/` | Otomatik testler |

## Yol haritası

- [x] Bota karşı mod, hesaplar, istatistikler, tema
- [x] Online masalar
- [x] Canlıya alma (Render + Neon Postgres)
- [x] Liderlik tablosu, masada sohbet, günlük ücretsiz jeton
- [x] Mobil uyum, ses efektleri
- [ ] Insurance (sigorta) bahsi
- [ ] Özel odalar

## Geliştirme notu

Bu proje, yapay zeka asistanı Claude (Anthropic) ile birlikte geliştirilmiştir.
