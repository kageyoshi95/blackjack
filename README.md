# Blackjack

Jetonla oynanan, gerçek para içermeyen blackjack. **Bota karşı** ve **online** (çok oyunculu masa) modları hazır.

## Çalıştırma
**Windows'ta en kolay yol:** `baslat.bat` dosyasına çift tıkla. Sunucuyu başlatır ve tarayıcıyı açar (Node.js kurulu olmalı). Açılan siyah pencere kapanırsa site de kapanır.

**Telefondan da denemek için:** `baslat-telefon.bat` dosyasına çift tıkla. Ekranda çıkan `http://192.168...:3000` adresini aynı Wi-Fi'daki telefonun tarayıcısına yaz. Windows güvenlik duvarı sorarsa "Özel ağlar" için izin ver.

Elle başlatmak istersen:
1. Bilgisayarında **Node.js 22.13 veya üstü** kurulu olmalı (https://nodejs.org, "LTS" sürümü).
2. Klasörde terminal/komut satırı aç ve şunu yaz:
   ```
   node server/server.js
   ```
3. Tarayıcıda şu adresi aç: http://localhost:3000

Ek paket kurmak gerekmez (`npm install` yok). Hesaplar `data/blackjack.db` dosyasında saklanır.
Durdurmak için terminalde `Ctrl + C`.

## Özellikler
- Kullanıcı adı + şifre ile kayıt/giriş (şifreler hash'lenir, düz metin saklanmaz)
- Hit, Stand, Double, Split (en fazla 4 el), blackjack 3:2, krupiye 17'de durur
- İstatistikler (oynanan, kazanılan, kaybedilen, beraberlik, kazanma oranı) ve jetonlar sunucuda tutulur, her cihazda aynıdır
- **Online mod:** 4 masa, her masada 5 koltuk. Herkes aynı krupiyeye karşı oynar, sırayla hamle yapılır (hamle süresi 20 sn, dolarsa otomatik "Dur"). Herkes bahis yapınca tur erken başlar, yoksa bahis süresi 15 sn. Bağlantı canlı akışla (SSE) sağlanır, ek paket gerekmez.
- Kartlar sırayla animasyonla dağıtılır; tema (hazır + özel renkler) hesaba kaydedilir
- Sayfa yenilense bile devam eden tur kaybolmaz

## Güvenlik notları
- Tüm kartlar ve sonuçlar sunucuda belirlenir; krupiyenin kapalı kartı tur bitene kadar tarayıcıya gönderilmez.
- Bahis, masaya konulduğu anda jetondan düşer; aynı jeton iki yerde (bot/masa) harcanamaz.
- Online masada yapılan bahisler tur bitene kadar veritabanında "emanet" tutulur; sunucu tur ortasında kapanırsa açılışta otomatik iade edilir.
- Oturum çerezi HttpOnly; 5 hatalı şifreden sonra 1 dk giriş kilidi.
- Canlıya alırken HTTPS kullan ve `SECURE_COOKIES=1` (proxy arkasındaysa ayrıca `TRUST_PROXY=1`) ortam değişkenlerini ayarla.

## Klasörler
| Yol | Görevi |
|---|---|
| `public/` | Tarayıcıda görünen kısım (html, css, js) |
| `public/js/engine.js` | Oyun kuralları (sunucu ve testler de kullanır) |
| `server/server.js` | Sunucu ve API |
| `server/db.js`, `auth.js`, `botgame.js` | Veritabanı, şifre/oturum, bota karşı oyun |
| `server/table.js` | Online masalar (koltuklar, bahis, sıra, krupiye, ödemeler) |
| `test/` | Testler (`node --test`) |

## Yol haritası
1. ~~Bota karşı mod, hesaplar, sunucu~~
2. ~~Online mod: lobi ve 5 kişilik ortak masa~~
3. Özel odalar (şifreli/arkadaşlara özel), masada sohbet, liderlik tablosu
4. Canlıya alma (sunucu gerektiği için Vercel yerine Render/Railway/Fly gibi bir yer)
5. Günlük ücretsiz jeton
