# Putting the site on a VPS

This guide takes a fresh Ubuntu server to a live, secure site. It covers HTTPS, the Node app, MongoDB on the same server, nightly backups and a one-command update. It takes about an hour.

```
Visitor ──HTTPS──▶ Nginx (ports 80/443) ──▶ Node app (127.0.0.1:3000) ──▶ MongoDB (127.0.0.1:27017)
                   TLS, gzip, rate limits      page, API, admin panel        enquiries, admins
```

Only Nginx faces the internet. The app and the database listen on the server itself only.

**Text in `<angle brackets>`** is yours to fill in. Run the commands on the server unless a step says "on your computer".

## What you need first

| Item | Notes |
|---|---|
| A VPS running **Ubuntu 24.04 LTS** | At least 1 vCPU and **2 GB RAM** if MongoDB runs on it (1 GB is enough with MongoDB Atlas instead). Any provider works: Hetzner, DigitalOcean, Hostinger, AWS Lightsail and others. |
| A **domain name** | e.g. `theaiaccounting.in` |
| **DNS records** pointing at the server | An `A` record for `@` and for `www` → the VPS IPv4 address (and `AAAA` for IPv6 if you have it). Do this first; it can take up to an hour to take effect. |
| An SSH key on your computer | Windows: `ssh-keygen -t ed25519` in PowerShell, then give the provider `~/.ssh/id_ed25519.pub` when creating the VPS. |
| `.env.production.local` | Already made in the project folder. It holds the generated secrets, the database password and your admin address. It is never committed. |

## 1. Secure the server

Log in as the user the provider gave you: `ssh root@<server-ip>` or `ssh ubuntu@<server-ip>`.

```bash
# Updates, plus automatic security updates from now on
sudo apt update && sudo apt -y upgrade
sudo apt -y install unattended-upgrades ufw fail2ban git curl ffmpeg   # ffmpeg: fast videos for slow phones (docs/VIDEO-SPEED.md)
sudo dpkg-reconfigure -f noninteractive unattended-upgrades

# Your own login user (skip if you already log in as a normal user with sudo)
sudo adduser <you>
sudo usermod -aG sudo <you>
sudo rsync --archive --chown=<you>:<you> ~/.ssh /home/<you>
```

Open a **second** terminal and check `ssh <you>@<server-ip>` works before you continue.

```bash
# SSH: keys only, no root login
sudo sed -i -E 's/^#?PasswordAuthentication .*/PasswordAuthentication no/; s/^#?PermitRootLogin .*/PermitRootLogin no/' /etc/ssh/sshd_config
sudo systemctl restart ssh

# Firewall: only SSH, HTTP and HTTPS. MongoDB and the app are never reachable from outside.
sudo ufw allow OpenSSH
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw --force enable

# fail2ban bans IPs that keep failing SSH logins (works out of the box)
sudo systemctl enable --now fail2ban
```

## 2. Install Node.js 22 LTS and Nginx

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt -y install nodejs nginx certbot
node -v     # v22.x
```

## 3. Install MongoDB 8.0 (skip if you use MongoDB Atlas)

These are the official MongoDB packages for Ubuntu 24.04:

```bash
curl -fsSL https://www.mongodb.org/static/pgp/server-8.0.asc | sudo gpg -o /usr/share/keyrings/mongodb-server-8.0.gpg --dearmor
echo "deb [ signed-by=/usr/share/keyrings/mongodb-server-8.0.gpg ] https://repo.mongodb.org/apt/ubuntu noble/mongodb-org/8.0 multiverse" | sudo tee /etc/apt/sources.list.d/mongodb-org-8.0.list
sudo apt update && sudo apt -y install mongodb-org
sudo systemctl enable --now mongod
```

## 4. Create the database users and switch on authentication

Open the Mongo shell with `mongosh` and create two users:

- **`siteAdmin`** manages MongoDB. Choose your own long password and keep it in your password manager; it is not used by the site.
- **`aiaccounting_app`** is the website's own user, which can only read and write the `aiaccounting` database. Its password is already in `.env.production.local`, inside `MONGODB_URI` between `aiaccounting_app:` and `@`. Copy it from there.

```javascript
use admin
db.createUser({ user: "siteAdmin", pwd: passwordPrompt(), roles: [ { role: "userAdminAnyDatabase", db: "admin" }, { role: "backup", db: "admin" }, { role: "restore", db: "admin" } ] })

use aiaccounting
db.createUser({ user: "aiaccounting_app", pwd: passwordPrompt(), roles: [ { role: "readWrite", db: "aiaccounting" } ] })
exit
```

`passwordPrompt()` asks for the password without showing it on screen.

Now lock MongoDB down. Edit `/etc/mongod.conf` (`sudo nano /etc/mongod.conf`) so it contains this. `bindIp` is usually there already, and you add the `security` part:

```yaml
net:
  port: 27017
  bindIp: 127.0.0.1
security:
  authorization: enabled
```

```bash
sudo systemctl restart mongod
# Test the website's login (paste the MONGODB_URI value from .env.production.local): prints 1
mongosh "<MONGODB_URI>" --quiet --eval 'db.runCommand({ping:1}).ok'
```

**Using MongoDB Atlas instead?** Create the database user there with **readWrite on `aiaccounting`** only. Under *Network Access*, allow **only your VPS IP**, not `0.0.0.0/0`. Then replace the `MONGODB_URI` line in `.env.production.local` with the Atlas connection string, and skip step 9 (Atlas makes backups).

## 5. Put the code on the server

The app runs as its own locked-down user, `aiaccounting`, from `/srv/aiaccounting`.

```bash
sudo useradd --system --create-home --home-dir /var/lib/aiaccounting --shell /usr/sbin/nologin aiaccounting
sudo mkdir -p /srv/aiaccounting && sudo chown aiaccounting:aiaccounting /srv/aiaccounting
sudo install -d -o aiaccounting -g aiaccounting -m 700 /var/lib/aiaccounting/uploads   # ad videos for prompt pages
sudo -u aiaccounting git clone https://github.com/Basiln7/AI-Accounting-LandingPage-.git /srv/aiaccounting
cd /srv/aiaccounting && sudo -u aiaccounting npm ci --omit=dev
sudo chmod +x deploy/*.sh
```

**Private repository** (recommended): give the server a read-only deploy key.

1. On the server, create the key:

   ```bash
   sudo -u aiaccounting ssh-keygen -t ed25519 -N "" -f /var/lib/aiaccounting/.ssh/id_ed25519
   sudo cat /var/lib/aiaccounting/.ssh/id_ed25519.pub
   ```

2. On GitHub, open the repo → Settings → Deploy keys → Add key, paste the key, and leave "Allow write access" **off**.
3. Clone with `git@github.com:Basiln7/AI-Accounting-LandingPage-.git` instead of the https address.

## 6. Install the production settings

On **your computer**, in the project folder (PowerShell):

```powershell
scp .env.production.local <you>@<server-ip>:/tmp/aiaccounting.env
```

On the **server**:

```bash
sudo mkdir -p /etc/aiaccounting
sudo mv /tmp/aiaccounting.env /etc/aiaccounting/aiaccounting.env
sudo chown root:aiaccounting /etc/aiaccounting/aiaccounting.env
sudo chmod 640 /etc/aiaccounting/aiaccounting.env    # readable by the app, nobody else
```

## 7. Start the app

```bash
sudo cp /srv/aiaccounting/deploy/aiaccounting.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now aiaccounting
sudo journalctl -u aiaccounting -n 20 --no-pager
```

You should see **`Production server listening on http://127.0.0.1:3000`** and **`Database connected.`** Warnings explain anything still to do; REQUIRE_2FA is turned on in step 10. Check it with:

```bash
curl -s http://127.0.0.1:3000/healthz    # → ok
```

## 8. HTTPS with Let's Encrypt, then Nginx

```bash
# 1. Free certificate for both addresses (Nginx's default site answers the check for now)
sudo certbot certonly --webroot -w /var/www/html -d <yourdomain.com> -d www.<yourdomain.com> --agree-tos -m <your-email> --no-eff-email

# 2. Our site config, with your domain filled in
sudo cp /srv/aiaccounting/deploy/nginx-aiaccounting.conf /etc/nginx/sites-available/aiaccounting
sudo sed -i 's/YOUR_DOMAIN/<yourdomain.com>/g' /etc/nginx/sites-available/aiaccounting
sudo ln -s /etc/nginx/sites-available/aiaccounting /etc/nginx/sites-enabled/
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t && sudo systemctl reload nginx

# 3. Automatic renewal (certbot's timer) reloads Nginx after each new certificate
echo -e '#!/bin/sh\nsystemctl reload nginx' | sudo tee /etc/letsencrypt/renewal-hooks/deploy/reload-nginx.sh
sudo chmod +x /etc/letsencrypt/renewal-hooks/deploy/reload-nginx.sh
sudo certbot renew --dry-run
```

Open `https://<yourdomain.com>`. The course page should load with the padlock.

## 9. Nightly backups (MongoDB on the VPS)

```bash
sudo apt -y install mongodb-database-tools
sudo cp /srv/aiaccounting/deploy/aiaccounting-backup.service /srv/aiaccounting/deploy/aiaccounting-backup.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now aiaccounting-backup.timer
sudo systemctl start aiaccounting-backup.service && sudo ls -lh /var/backups/aiaccounting   # first backup now
```

Backups are kept for 14 days in `/var/backups/aiaccounting`. Uploaded ad videos are copied to `/var/backups/aiaccounting/uploads`. **Copy them off the server too** (e.g. weekly with `rclone` to Google Drive or Backblaze B2, or download them with `scp`). A backup that only exists on the same server is lost along with that server.

## 10. Create your admin login, with two-step login

```bash
sudo /srv/aiaccounting/deploy/admin.sh add <you@example.com>     # asks for a 12+ character password
sudo /srv/aiaccounting/deploy/admin.sh 2fa <you@example.com>     # scan the key into Google/Microsoft Authenticator
```

Then make two-step login compulsory:

```bash
sudo sed -i 's/^REQUIRE_2FA=.*/REQUIRE_2FA=1/' /etc/aiaccounting/aiaccounting.env
sudo systemctl restart aiaccounting
```

Your admin panel is at **`https://<yourdomain.com>/<ADMIN_PATH>/`**. The value is in `.env.production.local`. Bookmark it and fill in **Site settings**: phone, WhatsApp, email, Instagram, address and batch date.

## 11. Check it is secure

From your computer:

| Check | Expected |
|---|---|
| `https://<yourdomain.com>/admin` | the 404 page |
| `https://<yourdomain.com>/package.json`, `/.env`, `/plan.md` | the 404 page |
| `http://<yourdomain.com>` | redirects to `https://` |
| [ssllabs.com/ssltest](https://www.ssllabs.com/ssltest/) | grade **A** or **A+** |
| [securityheaders.com](https://securityheaders.com) | grade **A** |
| `nmap -Pn <server-ip>` (if you have it) | only 22, 80 and 443 open |

## Updating the site later

Push changes to GitHub (`main`), then on the server:

```bash
sudo /srv/aiaccounting/deploy/deploy.sh
```

It pulls the code, installs dependencies, restarts the app, and confirms it is healthy. If not, it prints the error.

## Everyday commands

| What | Command |
|---|---|
| Live app log | `sudo journalctl -u aiaccounting -f` |
| Restart the app | `sudo systemctl restart aiaccounting` |
| Nginx errors | `sudo tail -f /var/log/nginx/aiaccounting.error.log` |
| Clear a login lockout | `sudo /srv/aiaccounting/deploy/admin.sh unlock` |
| Sign every admin out | `sudo /srv/aiaccounting/deploy/admin.sh signout-all` |
| Lost authenticator phone | `sudo /srv/aiaccounting/deploy/admin.sh 2fa-off <email>`, then `2fa` again |
| Restore a backup | `mongorestore --uri "<MONGODB_URI>" --gzip --archive=/var/backups/aiaccounting/<file> --drop` |
| Change a setting | `sudo nano /etc/aiaccounting/aiaccounting.env`, then restart the app |

## MongoDB in Docker: "Authentication failed"

MongoDB's Docker image uses `MONGO_INITDB_ROOT_USERNAME` / `MONGO_INITDB_ROOT_PASSWORD` **only the first time** it creates its data folder. If you change the password in those settings later, the real password stays the old one, and every login fails.

- **You remember the first password:** use it.
- **You don't:** from the website folder, run:
  ```bash
  bash deploy/reset-mongo-docker-password.sh
  ```
  The script:
  - backs up the data;
  - sets the admin password to the one in the container's settings;
  - creates the website's own user `aiaccounting_app` (it can only use the `aiaccounting` database);
  - writes the matching `MONGODB_URI` into `.env`.

  MongoDB is offline for about a minute. All data is kept.

## Monitoring (recommended)

Add a free uptime monitor (UptimeRobot or Better Stack) for `https://<yourdomain.com>/` that emails or messages you when the site is down.
