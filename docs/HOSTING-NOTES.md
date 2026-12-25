# VPS Hosting Notes for Beginners

How to host more projects on this server, one phase at a time. The notes start **after you have logged in to the VPS**.

The example project is **LMS**. For another project, replace `lms` with its name everywhere.

## The big picture

```
Visitor types lms.anyitems.in
        ↓
GoDaddy (DNS)    says which server to go to
        ↓
Nginx            the front door: receives every visitor
        ↓
Your project     kept running by PM2, on its own port
        ↓
MongoDB          stores the data
```

| Word | Simple meaning |
|---|---|
| **VPS** | Your own computer on the internet, always on |
| **Frontend** | What users see: pages, buttons, forms |
| **Backend** (API) | The hidden part: login, saving data, talking to the database |
| **Port** | A door number. Every running program needs a different one |
| **Nginx** | Receives visitors and sends them to the right project |
| **PM2** | Keeps projects running, and restarts them if they crash |
| **`.env`** | A private file with the project's settings and passwords |

**Order for every project:** Folder → Clone → Database → `.env` → Install → Build → PM2 → Domain → Nginx → HTTPS → Test

---

# PHASE 0: Prepare the server (only once, not per project)

Skip this phase if you have already done it.

**0.1 Add safety memory (swap).** If the memory fills up, the server uses this disk space instead of stopping your projects.

```bash
fallocate -l 4G /swapfile
chmod 600 /swapfile
mkswap /swapfile
swapon /swapfile
echo '/swapfile none swap sw 0 0' >> /etc/fstab
echo 'vm.swappiness=1' > /etc/sysctl.d/99-swap.conf
sysctl -p /etc/sysctl.d/99-swap.conf
```

The last two lines mean "use swap only when really needed", because disk is slower than memory.

✅ `free -h` shows `Swap: 4.0Gi`.

**0.2 Turn on compression for all sites.** Files are sent smaller, so pages open faster.

```bash
nano /etc/nginx/conf.d/compression.conf
```

Paste this, then save (**Ctrl+O**, **Enter**, **Ctrl+X**):

```nginx
gzip_vary on;
gzip_proxied any;
gzip_min_length 1024;
gzip_types text/plain text/css text/javascript application/javascript application/json image/svg+xml;
```

**0.3 Save the common proxy settings in one file.** Every project reuses it, so you don't type these lines again.

```bash
nano /etc/nginx/snippets/app-proxy.conf
```

```nginx
proxy_http_version 1.1;
proxy_set_header Host $host;
proxy_set_header X-Real-IP $remote_addr;
proxy_set_header X-Forwarded-For $remote_addr;
proxy_set_header X-Forwarded-Proto $scheme;
proxy_set_header Upgrade $http_upgrade;
proxy_set_header Connection $http_connection;
proxy_read_timeout 60s;
```

These lines tell your project who the visitor is. The two `Upgrade`/`Connection` lines make live chat and notifications work.

**0.4 Install the HTTPS helper, then check Nginx.**

```bash
apt update
apt install -y python3-certbot-nginx htop
nginx -t
systemctl reload nginx
```

✅ `nginx -t` says `test is successful`.

---

# PHASE 1: Learn the basic commands

| Command | What it does |
|---|---|
| `pwd` | Shows which folder you are in |
| `ls` | Lists the files here. `ls -la` also shows hidden files like `.env` |
| `cd /lms` | Goes into the folder `/lms` |
| `cd ..` | Goes back one folder |
| `mkdir /lms` | **M**a**k**es a **dir**ectory (folder) named `lms` |
| `nano file` | Opens a file to edit. Save: **Ctrl+O**, **Enter**. Exit: **Ctrl+X** |
| `cat file` | Shows what is inside a file |
| `cp a b` | Copies file `a` to `b` |
| `clear` | Clears the screen |
| `sudo -u lms …` | Runs a command as the user `lms` instead of root |

⚠️ `rm -rf folder` deletes a folder **forever**. There is no recycle bin. Read the folder name twice before pressing Enter.

---

# PHASE 2: Choose your project type

Find your project here first. It decides which parts you follow later.

| Type | Project has | Example |
|---|---|---|
| **A** | One app (frontend and backend together), or a Next.js app | AI Accounting |
| **B** | 1 frontend + 1 backend | A React site + a Node API |
| **C** | 2 frontends + 1 backend | A student site + an admin site + one API |
| **D** | 1 frontend + 2 backends | A site + a main API + a chat API |

Next, find out what kind of **frontend** you have:

| Frontend | After the build you get | Who runs it |
|---|---|---|
| React (Vite), Vue, plain HTML | Finished files in a `dist` folder | **Nginx** sends the files. No PM2, no port. Fastest |
| Next.js | A running program | **PM2**, on its own port |

A **backend** always runs with **PM2** on its own port.

**Choose free ports and write them down:**

| Port | Used by |
|---|---|
| 3000 | AI Accounting |
| 3001 | HRMS (reserved) |
| 3002 | LMS backend |
| 3003 | LMS second backend, or Next.js frontend |
| 27017 | MongoDB |

To see the ports in use: `ss -ltn`

---

# PHASE 3: Create the folder and user

**3.1 Create a user for the project**

```bash
useradd --system --create-home --home-dir /home/lms --shell /usr/sbin/nologin lms
```

`useradd` creates a Linux user. Each project gets its own, so if one project is hacked it can't open the others' files. `nologin` means nobody can log in to the server as this user.

**3.2 Create the folder**

```bash
mkdir /lms
```

`mkdir` creates a folder. This one is named `lms`. The `/` puts it at the root (top level) of the server.

**3.3 Give the folder to the user**

```bash
chown lms:lms /lms
```

`chown` means **ch**ange **own**er.

✅ `ls -ld /lms` shows `lms lms`.

---

# PHASE 4: Clone the project from GitHub

`git clone` downloads your code from GitHub to the server.

**Everything in one repo** (one app, or `frontend` and `backend` folders inside one repo):

```bash
cd /lms
sudo -u lms git clone https://github.com/YOUR_NAME/lms.git .
```

The dot `.` at the end means "put it in this folder". Don't forget it.

**Separate repos** (frontend and backend are different repos):

```bash
cd /lms
sudo -u lms git clone https://github.com/YOUR_NAME/lms-frontend.git frontend
sudo -u lms git clone https://github.com/YOUR_NAME/lms-backend.git backend
```

The last word is the folder name to create.

✅ `ls /lms` shows your files or folders.

| Type | Folders you should have |
|---|---|
| A | `/lms` |
| B | `/lms/frontend`, `/lms/backend` |
| C | `/lms/frontend`, `/lms/admin`, `/lms/backend` |
| D | `/lms/frontend`, `/lms/backend`, `/lms/chat` |

If your folders have other names (like `client` and `server`), use your names in the commands below.

<details>
<summary><b>Private repo?</b> Open this</summary>

GitHub asks for a password and refuses it. Use a **deploy key** instead: a key that can only read this one repo.

```bash
sudo -u lms mkdir -p -m 700 /home/lms/.ssh
sudo -u lms ssh-keygen -t ed25519 -N "" -f /home/lms/.ssh/backend_key
cat /home/lms/.ssh/backend_key.pub
```

1. Copy the line it prints.
2. On GitHub, open the repo → **Settings → Deploy keys → Add deploy key**. Paste it, and leave "Allow write access" off.
3. Clone with the key:

```bash
cd /lms
sudo -u lms -H git clone -c core.sshCommand="ssh -i /home/lms/.ssh/backend_key -o StrictHostKeyChecking=accept-new" git@github.com:YOUR_NAME/lms-backend.git backend
```

GitHub doesn't allow the same key on two repos. For the second repo, make another key with a new name, such as `frontend_key`.

</details>

---

# PHASE 5: Create the database

You already have one MongoDB running for all projects. For each project you add a **new database** with **its own username and password**.

**5.1 Make a strong password**

```bash
openssl rand -hex 24
```

It prints a long random password. Copy it to a safe place; you need it twice.

**5.2 Open MongoDB as the admin**

```bash
docker exec -it mongodb sh -c 'mongosh -u "$MONGO_INITDB_ROOT_USERNAME" -p "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin'
```

- `docker exec -it mongodb` goes inside the MongoDB container.
- `mongosh` is the MongoDB command screen. The admin login is read automatically.

✅ The line now starts with `test>`.

**5.3 Create the database user.** Type these one at a time:

```js
use lms
```

```js
db.createUser({ user: "lms_app", pwd: passwordPrompt(), roles: [{ role: "readWrite", db: "lms" }] })
```

It asks for a password. Paste the one from 5.1 and press Enter. It shows only stars `****`.

| Part | Meaning |
|---|---|
| `use lms` | Work in the database named `lms` |
| `user: "lms_app"` | The database **username** |
| `passwordPrompt()` | Asks for the **password** without showing it |
| `role: "readWrite", db: "lms"` | This user can use only the `lms` database |

✅ It prints `{ ok: 1 }`. Type `exit` to leave.

💡 The database itself appears when your project saves its first data. That's normal.

**5.4 Build the database URL**

```
mongodb://lms_app:PASSWORD@127.0.0.1:27017/lms?authSource=lms
          ───┬─── ───┬──── ────┬──── ──┬── ─┬─ ──────┬───────
         username password  this server port database  where the user was created
```

Replace `PASSWORD` with your password. This URL goes in the **backend's `.env`**, in the next phase.

⚠️ Never put the database URL in a frontend. Anyone can read frontend files.

**Two backends (type D)?**
- They share the same data: use the same URL in both.
- They have separate data: repeat 5.1–5.4 with a new name, such as database `lms_chat` and user `lms_chat_app`.

---

# PHASE 6: Create the `.env` files

`.env` holds the private settings. It's never on GitHub, so you create it on the server.

First see which settings your project needs:

```bash
cat /lms/backend/.env.example
```

**6.1 Backend `.env`**

```bash
nano /lms/backend/.env
```

```
NODE_ENV=production
HOST=127.0.0.1
PORT=3002
MONGODB_URI=mongodb://lms_app:PASSWORD@127.0.0.1:27017/lms?authSource=lms
JWT_SECRET=PASTE_A_NEW_RANDOM_VALUE
CORS_ORIGIN=https://lms.anyitems.in
```

- Use the **exact names your project uses**. Some projects say `MONGO_URI` or `DATABASE_URL`.
- Make each secret (like `JWT_SECRET`) with `openssl rand -hex 32`. Don't reuse the ones from your PC.

**Lock the file**, so only this project can read it:

```bash
chown lms:lms /lms/backend/.env
chmod 600 /lms/backend/.env
```

**Type A:** the file is `/lms/.env`. **Type D:** also create `/lms/chat/.env` with `PORT=3003`.

**6.2 Frontend `.env`** (only if your frontend uses one)

```bash
nano /lms/frontend/.env.production
```

```
VITE_API_URL=/api
```

`/api` means "the backend on this same address". Next.js names start with `NEXT_PUBLIC_` instead of `VITE_`.

⚠️ Check how your code uses this value. If the code adds `/api` itself (for example `API_URL + "/api/login"`), leave the value empty, or you get `/api/api/login`.

💡 The frontend reads this file **only while building**. If you change it, build again.

---

# PHASE 7: Install and build

**7.1 Backend**

```bash
cd /lms/backend
sudo -u lms -H npm ci
sudo -u lms -H npm run build --if-present
```

- `npm ci` installs the packages, with exactly the same versions as on your PC.
- `--if-present` means "build only if this project has a build step".

**7.2 Frontend**

```bash
cd /lms/frontend
sudo -u lms -H npm ci
sudo -u lms -H npm run build
ls dist
```

✅ `dist` contains `index.html`. (Some projects call it `build`. Next.js makes a hidden `.next` folder.)

**Type A:** run the backend commands inside `/lms`. **Type C:** also build `/lms/admin`. **Type D:** also install `/lms/chat`.

**7.3 Test the backend once**

```bash
cd /lms/backend
sudo -u lms -H npm start
```

✅ It says it is running, with no errors. Press **Ctrl+C** to stop it.

---

# PHASE 8: Keep it running with PM2

If you close the terminal, `npm start` stops. PM2 keeps it running.

**8.1 Start the backend**

```bash
cd /lms/backend
sudo -u lms -H pm2 start npm --name lms-backend -- start
```

`--name` is the name you will see in the list. The `start` at the end runs `npm start`.

**Type D**, second backend:

```bash
cd /lms/chat
sudo -u lms -H pm2 start npm --name lms-chat -- start
```

**Next.js** (frontend or type A). Give the port here, because Next.js does not read `PORT` from `.env`:

```bash
cd /lms/frontend
sudo -u lms -H pm2 start npm --name lms-frontend -- start -- -p 3003
```

React/Vue/HTML frontends don't need PM2. Nginx sends their files in Phase 10.

**8.2 Start again after a reboot**

```bash
sudo -u lms -H pm2 save
pm2 startup systemd -u lms --hp /home/lms
```

`pm2 save` remembers what is running. `pm2 startup` starts it when the server starts. If you add another app later, run `pm2 save` again.

**8.3 Stop the log files growing forever**

```bash
sudo -u lms -H pm2 install pm2-logrotate
```

**8.4 Check**

```bash
sudo -u lms -H pm2 ls
curl -i http://127.0.0.1:3002
```

✅ The status is **online**, and `curl` gets an answer. For a backend, even `404 Not Found` is fine here: it means the backend is answering.

| PM2 command | What it does |
|---|---|
| `sudo -u lms -H pm2 ls` | List this project's apps |
| `sudo -u lms -H pm2 logs lms-backend` | Show messages and errors (Ctrl+C to leave) |
| `sudo -u lms -H pm2 restart lms-backend` | Restart |
| `sudo -u lms -H pm2 stop lms-backend` | Stop |

⚠️ Each user has their own list. Plain `pm2 ls` shows root's list, which is empty.

---

# PHASE 9: Connect the domain name

GoDaddy → `anyitems.in` → **DNS** → **Add New Record**

| Type | Name | Value |
|---|---|---|
| A | `lms` | your server's IP |

**Type C** needs a second address for the second frontend: add another A record named `admin-lms`, with the same IP.

⚠️ Don't change the `@` record. That is your main website.

Wait 5–30 minutes, then check:

```bash
nslookup lms.anyitems.in
```

✅ It shows your server's IP.

---

# PHASE 10: Set up Nginx

Create the settings file:

```bash
nano /etc/nginx/sites-available/lms
```

Paste **only the one block that matches your type**.

### Type A: one app

```nginx
server {
    listen 80;
    server_name lms.anyitems.in;
    client_max_body_size 10m;

    location / {
        proxy_pass http://127.0.0.1:3002;
        include snippets/app-proxy.conf;
    }
}
```

### Type B: 1 frontend + 1 backend

```nginx
server {
    listen 80;
    server_name lms.anyitems.in;
    client_max_body_size 10m;

    root /lms/frontend/dist;
    index index.html;

    # Backend
    location /api/ {
        proxy_pass http://127.0.0.1:3002;
        include snippets/app-proxy.conf;
    }

    # Built files: the browser keeps them, so the next visit is fast
    location /assets/ {
        expires 1y;
        try_files $uri =404;
    }

    # Frontend pages
    location / {
        add_header Cache-Control "no-cache";
        try_files $uri $uri/ /index.html;
    }
}
```

**Is the frontend Next.js?** Delete the `root`, `index` and `location /assets/` parts, and use this as `location /`:

```nginx
    location / {
        proxy_pass http://127.0.0.1:3003;
        include snippets/app-proxy.conf;
    }
```

### Type C: 2 frontends + 1 backend

Two addresses, both using the same backend.

```nginx
# Student site
server {
    listen 80;
    server_name lms.anyitems.in;
    client_max_body_size 10m;
    root /lms/frontend/dist;
    index index.html;

    location /api/ {
        proxy_pass http://127.0.0.1:3002;
        include snippets/app-proxy.conf;
    }
    location /assets/ {
        expires 1y;
        try_files $uri =404;
    }
    location / {
        add_header Cache-Control "no-cache";
        try_files $uri $uri/ /index.html;
    }
}

# Admin site
server {
    listen 80;
    server_name admin-lms.anyitems.in;
    client_max_body_size 10m;
    root /lms/admin/dist;
    index index.html;

    location /api/ {
        proxy_pass http://127.0.0.1:3002;
        include snippets/app-proxy.conf;
    }
    location /assets/ {
        expires 1y;
        try_files $uri =404;
    }
    location / {
        add_header Cache-Control "no-cache";
        try_files $uri $uri/ /index.html;
    }
}
```

### Type D: 1 frontend + 2 backends

One address. Nginx looks at the path to choose the backend.

```nginx
server {
    listen 80;
    server_name lms.anyitems.in;
    client_max_body_size 10m;
    root /lms/frontend/dist;
    index index.html;

    # Main backend
    location /api/ {
        proxy_pass http://127.0.0.1:3002;
        include snippets/app-proxy.conf;
    }
    # Chat backend
    location /chat/ {
        proxy_pass http://127.0.0.1:3003;
        include snippets/app-proxy.conf;
    }
    location /assets/ {
        expires 1y;
        try_files $uri =404;
    }
    location / {
        add_header Cache-Control "no-cache";
        try_files $uri $uri/ /index.html;
    }
}
```

### What the lines mean

| Line | Meaning |
|---|---|
| `server_name` | The address this block answers |
| `root` | The folder with the built frontend |
| `location /api/` | Rule for addresses that start with `/api/` |
| `proxy_pass` | Send the visitor to this port |
| `try_files … /index.html` | Lets React/Vue pages work when the user presses refresh |
| `client_max_body_size` | The largest upload allowed. Use `200m` if teachers upload videos |

💡 **The slash matters.** A visitor opens `/api/login`:

| You write | Backend receives | Use it when the backend's routes are |
|---|---|---|
| `proxy_pass http://127.0.0.1:3002;` | `/api/login` | `/api/login` |
| `proxy_pass http://127.0.0.1:3002/;` | `/login` | `/login` |

### Turn it on

```bash
ln -s /etc/nginx/sites-available/lms /etc/nginx/sites-enabled/lms
nginx -t
systemctl reload nginx
```

- `ln -s` makes a shortcut in the "enabled" folder, which switches the site on.
- `nginx -t` tests the settings. **If it shows an error, don't reload.** Fix the file first.

✅ `http://lms.anyitems.in` opens your project.

---

# PHASE 11: Turn on HTTPS

```bash
certbot --nginx -d lms.anyitems.in --redirect --agree-tos --register-unsafely-without-email
```

**Type C**, both addresses:

```bash
certbot --nginx -d lms.anyitems.in -d admin-lms.anyitems.in --redirect --agree-tos --register-unsafely-without-email
```

Certbot gets a free certificate, adds it to your Nginx file, and renews it by itself.

✅ `https://lms.anyitems.in` opens with the padlock 🔒.

---

# PHASE 12: Final test

- [ ] The site opens with the padlock, on a computer and on a phone
- [ ] Login works
- [ ] Add something and refresh: it's still there
- [ ] Open an inner page (like `/courses`) and refresh: no 404
- [ ] Your other projects still open
- [ ] At a quiet time, type `reboot`, wait 1–2 minutes, and check that all the sites open. This takes every project offline for a moment

---

# PHASE 13: Update a project later

First test on your PC and push to GitHub. Then on the server:

**Backend**

```bash
cd /lms/backend
sudo -u lms -H git pull
sudo -u lms -H npm ci
sudo -u lms -H npm run build --if-present
sudo -u lms -H pm2 restart lms-backend
```

**Frontend (React/Vue)**

```bash
cd /lms/frontend
sudo -u lms -H git pull
sudo -u lms -H npm ci
sudo -u lms -H npm run build
```

No restart needed: Nginx sends the new files straight away. For Next.js, also run `sudo -u lms -H pm2 restart lms-frontend`.

💡 `npm ci` and `restart` cause a short pause (seconds to a minute), so update when few people are online.

**Back up the database before a big update**

```bash
mkdir -p -m 700 /root/backups
docker exec mongodb sh -c 'mongodump -u "$MONGO_INITDB_ROOT_USERNAME" -p "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin --db lms --gzip --archive' > /root/backups/lms-$(date +%F).gz
ls -lh /root/backups
```

This copy is on the same server. Download it to your PC too, in case the server itself is lost.

---

# PHASE 14: Keep it fast for users

No setup can promise zero lag, but these prevent most of it.

| Do this | Why |
|---|---|
| Let Nginx send React/Vue files (Phase 10) | Much faster than sending them through Node |
| Resize images and use WebP, ideally under 200 KB | Big images are the most common cause of slow pages |
| Put course videos on YouTube, Vimeo or Bunny | Many people watching from your VPS can fill its connection and slow every project |
| Add database **indexes** on fields you search by (email, course ID) | Without them, searches slow down as data grows |
| Load lists in pages (20 at a time) | Loading 5,000 rows at once is slow |
| Never run `npm run dev` on the server | It's slow and not safe for real visitors |

**Check the server's health**

| Command | Shows | Worry when |
|---|---|---|
| `htop` (press `q` to leave) | CPU and memory, live | The CPU bars stay near 100% |
| `free -h` | Memory | "available" is under 1 GB |
| `df -h /` | Disk space | Use% is over 80% |
| `sudo -u lms -H pm2 ls` | Restart count (↺) | The number keeps going up: the app is crashing |

---

# PHASE 15: Fix common problems

| You see | Usual cause | Do this |
|---|---|---|
| **502 Bad Gateway** | The backend isn't running, or the port is wrong | `pm2 ls`, then `pm2 logs`. Check that `PORT` matches `proxy_pass` |
| **404** when refreshing a page | `try_files` line missing | Check `location /` in Phase 10 |
| **403 Forbidden** | Wrong `root`, or the frontend isn't built | `ls /lms/frontend/dist` |
| **413 Too Large** | Upload over the limit | Raise `client_max_body_size` |
| **Authentication failed** | Wrong database password, or `authSource` | Compare with step 5.4 |
| **EADDRINUSE** | The port is already used | `ss -ltnp`, then choose another port |
| **CORS error** in the browser | Frontend and backend use different addresses | Use `/api` on the same address, and check `CORS_ORIGIN` |
| **Permission denied** | Files belong to root | `chown -R lms:lms /lms` |
| Changed `.env`, nothing happens | The app still has the old settings | Restart with PM2. For a frontend, build again |
| The site doesn't open at all | DNS or Nginx | `nslookup lms.anyitems.in`, then `nginx -t` |

**Where to look first:**

```bash
sudo -u lms -H pm2 logs lms-backend --lines 50
tail -n 30 /var/log/nginx/error.log
```

---

# Quick checklist for each new project

- [ ] 2. Type chosen (A, B, C or D) and free ports written down
- [ ] 3. User and folder created
- [ ] 4. Code cloned
- [ ] 5. Database user created
- [ ] 6. `.env` created and locked
- [ ] 7. Installed and built
- [ ] 8. Running in PM2, and `pm2 save` done
- [ ] 9. DNS record added
- [ ] 10. Nginx file added, `nginx -t` OK
- [ ] 11. HTTPS on
- [ ] 12. Tested

**Golden rules**
1. One project = one folder, one user, one database. One running app = one port.
2. Never put `.env` or passwords on GitHub, in chat or in screenshots.
3. Never edit code on the server. Change it on your PC, push, then pull.
4. Always run `nginx -t` before reloading Nginx. A mistake there can affect every site.

**Not covered here:** PHP/WordPress, Python, MySQL and PostgreSQL. The folder, domain and HTTPS phases are the same, but installing and running them is different.
