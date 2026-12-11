# Демо-сайт кафе «Тёплый угол» (Astro + Decap CMS)

Образец для портфолио: кафе в Караганде. Главная, меню с ценами в ₸, бронь столика → Telegram,
контакты, карта (2ГИС + Google), панель `/admin/`, где владелец сам правит меню, цены, фото и контакты.

## Что внутри

| Путь | Что это |
|---|---|
| `src/data/*.json` | Весь контент: меню, главная, контакты. Это правит клиент через CMS |
| `src/assets/uploads/` | Фото. Astro сам делает из них WebP/AVIF нужных размеров |
| `src/pages/` | Страницы: `/`, `/menu/`, `/privacy/`, 404 |
| `src/components/` | Карточка блюда, форма брони, карта |
| `netlify/functions/booking.mjs` | Приём брони: проверки, антиспам, отправка в Telegram |
| `public/admin/` | Decap CMS: `index.html` + `config.yml` (какие поля редактируются) |
| `netlify.toml` | Сборка, CSP и прочие заголовки безопасности, кеш |

## 1. Запуск на Windows (PowerShell, VS Code)

Нужен **Node.js 22.23+ или 24 LTS** (Astro 7 требует новее 22.23). Проверка: `node -v`.

```powershell
# распаковать архив, затем:
cd C:\projects\cafe-demo
npm install          # ~1 минута
npm run dev          # сайт на http://localhost:4321
```

Сборка, как на хостинге: `npm run build`, затем `npm run preview`.

## 2. CMS локально (без интернета и логина)

Два терминала в VS Code (`Ctrl+Shift+` ` ` — новый терминал):

```powershell
npm run cms    # терминал 1: локальный сервер Decap (пишет прямо в файлы проекта)
npm run dev    # терминал 2
```

Откройте http://localhost:4321/admin/ → «Войти». Изменения сразу видны в `src/data/*.json`.

## 3. Бот для заявок в Telegram

1. В Telegram: `@BotFather` → `/newbot` → получите **токен**.
2. Создайте группу «Брони», добавьте туда бота, напишите в группе любое сообщение.
3. Откройте в браузере `https://api.telegram.org/bot<ТОКЕН>/getUpdates` и найдите `"chat":{"id":-100...}` — это **chat id**.
4. Токен и chat id — **только** в переменные окружения Netlify (шаг 4). В код и в Git — никогда.

Проверить форму локально с функцией: `npm i -g netlify-cli`, создать `.env` по образцу `.env.example`, затем `netlify dev`
(сайт откроется на http://localhost:8888, форма будет реально слать в Telegram).

## 4. Деплой на Netlify

1. Создать **приватный** репозиторий на GitHub и запушить проект:
   ```powershell
   git init; git add .; git commit -m "Демо-сайт кафе"
   git branch -M main
   git remote add origin https://github.com/<логин>/cafe-demo.git
   git push -u origin main
   ```
2. Netlify → Add new project → Import from GitHub → выбрать репозиторий. Настройки сборки подтянутся из `netlify.toml`.
3. Site configuration → Environment variables: `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `SITE_URL` (например `https://cafe-demo.netlify.app`). Затем Deploys → Trigger deploy.
4. CMS для клиента: Project configuration → **Identity** → Enable; Registration → **Invite only**; Services → **Git Gateway** → Enable. Identity → Invite users → e-mail владельца. Он получит письмо, задаст пароль и попадёт в `/admin/`.
5. В логе деплоя проверить строку о rate limit для функции `booking` (правило применяется после деплоя).
6. Проверка заголовков: https://securityheaders.com и PageSpeed: https://pagespeed.web.dev (цель — 90+ на мобильных).

## 5. Перед сдачей клиенту (чек-лист)

- [ ] `src/data/settings.json`: название, телефон, WhatsApp, адрес, координаты из 2ГИС, ссылка на карточку 2ГИС
- [ ] `astro.config.mjs` и `public/robots.txt`: домен клиента
- [ ] Реальные фото (от 1600 px для первого экрана), загрузить через `/admin/`
- [ ] Время работы в форме (`BookingForm.astro`: `min/max` у времени) и в функции (`booking.mjs`: проверка `08:00–22:00`)
- [ ] Текст `/privacy/` сверить с юристом
- [ ] Тестовая бронь дошла в Telegram; повторная 6 раз подряд — получили «слишком много попыток»

## Безопасность: что сделано

- **Секреты**: только переменные окружения Netlify; `.env` в `.gitignore`.
- **Форма**: honeypot, проверка времени заполнения (≥ 3 с), валидация в браузере и на сервере, лимит Netlify 5 запросов/мин с IP + запасной лимит в памяти, лимит размера запроса 4 КБ.
- **CSRF**: у сайта нет cookie и сессий, подделывать нечего; дополнительно функция принимает только JSON и только с `Origin` своего домена.
- **XSS/инъекции**: Astro экранирует весь вывод; ответ сервера показывается через `textContent`; в Telegram текст уходит без `parse_mode`, разметка из полей не исполняется. Базы данных нет — SQL-инъекций нет как класса.
- **Заголовки**: строгий CSP без `unsafe-inline`, HSTS, nosniff, Referrer-Policy, запрет встраивания в iframe. Для `/admin/` CSP мягче (требование Decap) — страница закрыта логином и не индексируется.
- **Сторонний код**: на страницах для посетителей — ни одного внешнего скрипта. Decap CMS грузится с unpkg с точной версией и SRI-хешем.
- **HTTPS**: Netlify выдаёт сертификат и редиректит http → https автоматически; HSTS закрепляет это в браузере.

## Обновление Decap CMS (пересчёт SRI)

```powershell
npm pack decap-cms@<версия>
tar -xzf decap-cms-<версия>.tgz
# хеш (PowerShell 7):
$h = [Convert]::ToBase64String((Get-FileHash package\dist\decap-cms.js -Algorithm SHA384 | % { [Convert]::FromHexString($_.Hash) }))
"sha384-$h"
```
Поменять версию и `integrity` в `public/admin/index.html` и версию в CSP для `/admin/*` в `netlify.toml`.
