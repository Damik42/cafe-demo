# Демо-сайт кафе «Тёплый угол» (Astro + Decap CMS)

Образец для портфолио: кафе в Караганде. Главная, меню с ценами в ₸, бронь столика → Telegram,
контакты, карта (2ГИС + Google), панель `/admin/`, где владелец сам правит меню, цены, фото и контакты.

## Что внутри

| Путь | Что это |
|---|---|
| `src/data/*.json` | Весь контент: меню, главная, контакты. Это правит клиент через CMS |
| `src/assets/uploads/` | Фото. Astro сам делает из них WebP/AVIF нужных размеров |
| `src/pages/` | Страницы: `/`, `/menu/`, `/privacy/`, 404; `robots.txt.ts` — robots.txt с адресом из `SITE_URL` |
| `src/components/` | Карточка блюда, форма брони, карта |
| `netlify/functions/booking.mjs` | Приём брони: проверки, антиспам, отправка в Telegram |
| `public/admin/` | Decap CMS: `index.html` + `config.yml` (какие поля редактируются) |
| `netlify.toml` | Сборка, CSP и прочие заголовки безопасности, кеш |
| `tests/` | Тесты функции брони без сети: `npm test` |
| `.github/CODEOWNERS` | Чьё одобрение нужно для правок кода и контактов (см. раздел 5) |

## 1. Запуск на Windows (PowerShell, VS Code)

Нужен **Node.js 22.23+ или 24 LTS** (Astro 7 требует новее 22.23). Проверка: `node -v`.

```powershell
# распаковать архив, затем:
cd C:\projects\cafe-demo
npm install          # ~1 минута
npm run dev          # сайт на http://localhost:4321
```

Сборка, как на хостинге: `npm run build`, затем `npm run preview`. Тесты функции брони: `npm test`.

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

## 5. Защита репозитория (обязательно для сайта клиента)

Git Gateway даёт вошедшему в `/admin/` запись во **весь** репозиторий. Кто узнал пароль клиента — может
поменять код функции брони или телефон кафе на свой. Защита:

1. `publish_mode: editorial_workflow` в `public/admin/config.yml` уже включён — правки идут через pull request.
2. **Отдельный GitHub-аккаунт для Git Gateway** (например, `cafe-cms-bot`): пригласите его в репозиторий с правом Write,
   выпустите у него fine-grained token только на этот репозиторий (Contents и Pull requests: Read and write)
   и вставьте в Netlify → Identity → Services → Git Gateway. Зачем: Git Gateway действует от имени владельца токена.
   Если это ваш токен, а вы в списке обхода правил (иначе вы не сможете сами вливать код), — защита не работает.
3. GitHub → Settings → Rules → Rulesets → New branch ruleset на `main`: Enforcement **Active**;
   «Require a pull request before merging» с **Required approvals = 0** и галочкой «Require review from Code Owners»;
   «Block force pushes», «Restrict deletions». Bypass list — **только ваш аккаунт**, бот туда не добавляется.
4. `.github/CODEOWNERS` уже настроен: код и `src/data/settings.json` (телефон, WhatsApp, часы) — только с вашего
   одобрения; меню, главная и фото — без него (клиент публикует их сам).
5. Netlify Identity: Registration — **Invite only**, External providers — выключены. Двухфакторной защиты у Identity
   нет: попросите клиента поставить длинный уникальный пароль (менеджер паролей).

## 6. Перед сдачей клиенту (чек-лист)

- [ ] `src/data/settings.json`: название, телефон, WhatsApp, адрес, координаты из 2ГИС, ссылка на карточку 2ГИС
- [ ] `SITE_URL` в Netlify (переменная доступна при сборке): домен клиента — из неё берутся canonical, sitemap и `robots.txt`
- [ ] Реальные фото (от 1600 px для первого экрана), загрузить через `/admin/`
- [ ] Время работы в форме (`BookingForm.astro`: `min/max` у времени) и в функции (`booking.mjs`: проверка `08:00–22:00`)
- [ ] Текст `/privacy/` сверить с юристом
- [ ] Тестовая бронь дошла в Telegram; повторная 6 раз подряд — получили «слишком много попыток»
- [ ] `.github/CODEOWNERS`: логин владельца репозитория (2 строки)
- [ ] Git Gateway — токен бот-аккаунта; ruleset на `main` активен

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
