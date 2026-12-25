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
- **Bota karşı mod:** hit, stand, double, split (en fazla 4 el), sigorta (insurance, 2:1), blackjack 3:2 öder, krupiye 17'de durur
- **Online masalar:** 4 masa, her masada 5 koltuk. Herkes aynı krupiyeye karşı oynar, hamleler sırayla yapılır, ekran canlı güncellenir
- **Tek kazanan hepsini alır:** online blackjack masasında bir turu sadece 1 kişi kazanırsa kaybedenlerin bahisleri de ona gider. 2 veya daha fazla kazanan varsa herkes kendi payını alır
- **Rulet (Avrupa, tek sıfır):** herkes aynı çarkı izler. Sayı, düz, düzine, sütun, kırmızı/siyah, tek/çift, 1-18/19-36 bahisleri. Sonuç sunucuda `crypto.randomInt` ile seçilir, bahisler çark dönmeden önce emanete alınır Masadaki herkesin bahsi jeton yığınları olarak tabloda görünür.
- **Çek:** jetonu 10'un altına düşen oyuncu ana menüden 500 jetonluk çek alır (atomik tek SQL komutu, çift tıklamayla iki kez alınamaz)
- **Jackpot salonu:** üç slot makinesi: Klasik (3 makara, bahis 10-100), Mega (5 makara, 100-1000), Kraliyet (7 makara, 500-5000). Hepsi yaklaşık %92 geri dönüşlü. 5 ve 7 makarada soldan ardışık aynı semboller öder, dizi uzadıkça çarpan büyür. Otomatik çevirme ×10/25/50/100 (jackpotta ya da jeton bitince durur). Jackpot havuzu blackjack, rulet ve slotların evin kazancının %3'üyle dolar (1000'den başlar); en yüksek bahisle jackpot dizisini (3 makarada 7-7-7, 5 ve 7 makarada soldan 4+ adet 7) yakalayan havuzun hepsini alır. Online masada ya da aktif bot elinde slot oynanamaz.
- **Admin:** `ADMIN_USERNAME` ve `ADMIN_PASSWORD` ortam değişkenleriyle tanımlanan hesap (şifre koda yazılmaz). Dolu masaya girebilir, masadaki oyuncuyu atabilir (atılan 2 dakika geri giremez), adının yanında ADMIN etiketi görünür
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

## Teknik kararlar

- **Framework yok (`node:http`, saf JS):** HTTP, çerezler, yönlendirme ve SSE'nin altta nasıl çalıştığını öğrenmek için bilinçli seçim. Gerçek bir ekip projesinde Express/Fastify kullanırdım.
- **Oyun mantığı sunucuda:** istemciye güvenilmez. Kartlar sunucuda dağıtılır, krupiyenin kapalı kartı tur bitene kadar tarayıcıya hiç gönderilmez. Kural motoru (`engine.js`) hem sunucuda hem arayüzde paylaşılır, böylece kurallar tek yerde durur.
- **WebSocket yerine SSE:** veri akışı ağırlıklı olarak sunucudan istemciye. Hamleler zaten normal HTTP istekleri. SSE daha basit, ek paket gerektirmiyor ve proxy'lerden kolay geçiyor.
- **Emanet (escrow) sistemi:** online bahis, bakiyeden düşülürken aynı işlemde emanete yazılır. Sunucu tur ortasında ölürse emanet iade edilir. Deploy sırasında eski ve yeni sunucu bir süre birlikte çalıştığı için her emanet bir `boot_id` taşır ve sunucular "hayattayım" sinyali (heartbeat) yazar. Yeni sunucu yalnızca sinyali kesilmiş sunucuların emanetini iade eder; böylece canlı bir masanın bahsi yanlışlıkla iade edilip jeton çoğalmaz.
- **Atomik bakiye işlemleri:** `UPDATE ... WHERE chips >= miktar` ile "yeterliyse düş" tek komutta yapılır. Aynı anda iki istek gelse de bakiye eksiye düşmez. Günlük bonus da aynı mantıkla tek seferde alınır.
- **Masa başına işlem kuyruğu:** aynı masaya gelen hamleler sırayla işlenir, böylece yarış durumu (race condition) oluşmaz.
- **İki veritabanı, tek arayüz:** yerelde kurulumsuz SQLite, canlıda kalıcı Postgres (Render'ın ücretsiz diski kalıcı değil). İkisi de aynı `async` store arayüzünü sunar; `DATABASE_URL` varsa Postgres seçilir. Testler iki veritabanında da çalıştırıldı.
- **Bilinen sınırlar:** masalar ve sohbet sunucu belleğinde olduğu için yalnızca tek sunucu örneğiyle çalışır (ölçeklemek için Redis gibi ortak bir yapı gerekir). Yük testi yapılmadı, e-posta doğrulaması ve şifre sıfırlama yok.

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
| `public/js/roulette.js` | Rulet arayüzü (bahis tablosu, geçmiş) |
| `public/js/wheel3d.js` | 3D görünümlü çark (canvas, kütüphanesiz) |
| `public/js/engine.js` | Oyun kuralları. Sunucu ve testler de kullanır |
| `server/server.js` | HTTP sunucusu ve API |
| `server/table.js` | Online masalar (koltuklar, bahis, sıra, krupiye, ödemeler) |
| `server/roulette.js` | Rulet masası (bahis tablosu, ödeme oranları, çark turu) |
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
- [x] Insurance (sigorta) bahsi
- [x] Rulet, çek ve tek kazanan kuralı
- [ ] Özel odalar (şimdilik planlanmıyor)

## Geliştirme notu

Bu proje, yapay zeka asistanı Claude (Anthropic) ile birlikte geliştirilmiştir.

## Bilardo düellosu

8 top bilardo, bire bir. Bir oyuncu bahis seçip meydan okur (varsayılan 5.000 / 10.000 / 25.000 / 50.000 jeton, `POOL_STAKES=5000,10000` ortam değişkeniyle değişir), başka biri katılınca iki bahis da emanete alınır. Kazanan toplamı (2x) alır, komisyon yoktur.
Vuruşu sunucu simüle eder (`server/billiards.js`), tarayıcılar kaydı oynatır. Kurallar: açık masada ilk giren top grubu belirler, faulde rakip beyaz topu istediği yere koyar, 8'i erken sokan kaybeder. Tur süresi 40 sn (3 kez kaçıran yenilir), bağlantısı 60 sn kopan yenilir. Efekt (spin) ve cep söyleme yoktur.

Not: Bilardo şimdilik kapalı (arayüzden kaldırıldı, sunucu uçları `POOL_ENABLED=1` olmadan 404 döner). Kod `server/billiards.js`, `server/pool.js`, `public/js/pool.js` içinde duruyor; arayüz bağlantıları sonra yeniden eklenecek.
