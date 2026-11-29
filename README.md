# ♠ Blackjack

Jetonla oynanan, **gerçek para içermeyen** çok oyunculu blackjack. Bota karşı tek kişilik mod ve 5 kişilik online masalar var.

## Özellikler

- Kullanıcı adı ve şifre ile kayıt / giriş
- **Bota karşı mod:** hit, stand, double, split (en fazla 4 el), blackjack 3:2 öder, krupiye 17'de durur
- **Online masalar:** 4 masa, her masada 5 koltuk. Herkes aynı krupiyeye karşı oynar, hamleler sırayla yapılır, ekran canlı güncellenir
- **İstatistikler:** oynanan, kazanılan, kaybedilen, beraberlik ve kazanma oranı
- **Kişiselleştirilebilir tema:** hazır temalar veya kendi seçtiğin renkler (hesaba kaydedilir)
- Jetonlar, istatistikler ve tema sunucuda tutulur, her cihazda aynıdır

## Teknik detaylar

- **Altyapı:** Node.js, saf JavaScript arayüz, SQLite (`node:sqlite`). Harici paket bağımlılığı yok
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

## Klasör yapısı

| Yol | Açıklama |
|---|---|
| `public/` | Tarayıcı tarafı (HTML, CSS, JS) |
| `public/js/engine.js` | Oyun kuralları. Sunucu ve testler de kullanır |
| `server/server.js` | HTTP sunucusu ve API |
| `server/table.js` | Online masalar (koltuklar, bahis, sıra, krupiye, ödemeler) |
| `server/botgame.js` | Bota karşı oyun |
| `server/db.js`, `server/auth.js` | Veritabanı, şifre ve oturum işlemleri |
| `test/` | Otomatik testler |

## Yol haritası

- [x] Bota karşı mod, hesaplar, istatistikler, tema
- [x] Online masalar
- [ ] Canlıya alma
- [ ] Liderlik tablosu, masada sohbet, özel odalar
- [ ] Günlük ücretsiz jeton, ses efektleri
- [ ] Mobil uyumun iyileştirilmesi

## Geliştirme notu

Bu proje, yapay zeka asistanı Claude (Anthropic) ile birlikte geliştirilmiştir.
