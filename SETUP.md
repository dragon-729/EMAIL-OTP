# पूरा setup (सिर्फ़ फ़ोन से)

## 1. Supabase (database)
supabase.com पर New project → SQL Editor में `backend/schema.sql` paste करके Run → Connect → **Session pooler** URI कॉपी करें और उसमें अपना database password डालें।

## 2. Brevo (email)
brevo.com पर account → Senders में अपना email verify करें → SMTP & API → API Keys → नई key बनाएँ।

## 3. GitHub
github.com पर `keyline` नाम का खाली repo बनाएँ (README के बिना)। Settings → Developer settings → Tokens (classic) से `repo` अनुमति वाला token बनाएँ। फिर Termux में एक-एक line चलाएँ (zip Download folder में होनी चाहिए):

    pkg install git unzip -y
    termux-setup-storage
    unzip ~/storage/downloads/keyline-otp-api.zip -d ~/keyline
    cd ~/keyline
    git init -b main
    git config user.name "dragon-729"
    git config user.email "YOUR_GITHUB_EMAIL"
    git add .
    git commit -m "first version"
    git remote add origin https://github.com/dragon-729/keyline.git
    git push -u origin main

Password माँगे तो token paste करें। Token किसी को न भेजें।

## 4. Render (backend)
render.com → New → **Blueprint** → `keyline` repo चुनें। माँगी गई values भरें:
- DATABASE_URL: Supabase वाली URI
- BREVO_API_KEY, SENDER_EMAIL: Brevo वाली
- APP_URL: अभी `https://example.com` (step 5 के बाद बदलें)

Deploy के बाद अपना `https://….onrender.com` URL कॉपी करें।

## 5. Netlify (website)
GitHub पर `netlify.toml` edit करें, `https://YOUR-BACKEND.onrender.com` की जगह Render URL डालें और Commit करें। फिर netlify.com → Add new project → Import from GitHub → `keyline` → Deploy।

मिला हुआ Netlify URL, Render के Environment में `APP_URL` पर डालें (आख़िर में `/` नहीं)।

## 6. टेस्ट
Site पर Create account → email का verify link खोलें → Log in → API keys → key बनाएँ। Termux में:

    curl -X POST https://YOUR-SITE.netlify.app/api/v1/otp/send -H "Authorization: Bearer YOUR_KEY" -H "Content-Type: application/json" -d '{"email":"you@example.com"}'

Free Render सो जाता है, इसलिए पहली request धीमी हो सकती है या एक बार fail हो सकती है। दोबारा चलाएँ।
