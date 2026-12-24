// ─────────────────────────────────────────────────────────────
// DEOLS Sites API — WordPress Site Provisioning & Management
// ─────────────────────────────────────────────────────────────

import { existsSync, readFileSync, writeFileSync, mkdirSync, unlinkSync, renameSync, createReadStream } from 'fs';
import { join, dirname } from 'path';
import os from 'os';
import { config } from '../config.js';
import { shell, run, sanitizeDomain, isValidDomain } from '../utils/shell.js';
import {
  ensureOlsListeners,
  addVirtualHostToOls,
  removeVirtualHostFromOls,
  generateCyberpanelVhConf,
  getVirtualHostConfig,
  updateVirtualHostSSL,
} from '../utils/ols-config.js';
import {
  generateSystemUsername,
  ensureSystemUser,
  detectSystemUser,
  enforceDirectorySecurity,
  fixWordPressPluginPermissions,
  createOrUpdateSystemdSlice,
  applyDiskQuota,
  getSystemQuotaStatus,
  getRealTimeUserMetrics,
} from '../services/isolation.js';
import {
  generateFullWpConfig,
  ensureFullWpConfigFile,
  ensureDirectFsMethod,
  parseWpConfig,
} from '../utils/wp-config.js';
import {
  injectStaticAssetHtaccess,
  removeStaticAssetHtaccess,
  ensureMuPluginCacheOptimizer,
  ensureVhConfExpires,
  getSiteStaticCacheStatus,
  optimizeWordPressStaticCache,
  checkStaticAssetCaching,
} from '../services/staticCache.js';
import {
  createSiteBackup,
  listSiteBackups,
  getSiteBackupFilePath,
  restoreSiteBackup,
  deleteSiteBackup,
} from '../services/siteBackup.js';

const SITES_FILE = join(config.dataDir, 'sites.json');

function loadSites() {
  if (!existsSync(SITES_FILE)) return [];
  try {
    return JSON.parse(readFileSync(SITES_FILE, 'utf-8'));
  } catch {
    return [];
  }
}

function saveSites(sites) {
  writeFileSync(SITES_FILE, JSON.stringify(sites, null, 2));
}

async function resolveWpCliBin() {
  let wpBin = config.bin.wp || '/usr/local/bin/wp';
  if (!existsSync(wpBin)) {
    if (existsSync('/usr/bin/wp')) {
      wpBin = '/usr/bin/wp';
    } else if (process.platform === 'linux') {
      try {
        await shell('curl -fsSL -o /usr/local/bin/wp https://raw.githubusercontent.com/wp-cli/builds/gh-pages/phar/wp-cli.phar && chmod +x /usr/local/bin/wp 2>/dev/null || true');
        if (existsSync('/usr/local/bin/wp')) wpBin = '/usr/local/bin/wp';
      } catch {}
    }
  }
  return wpBin;
}

function resolvePhpCliBin(ver = '83') {
  const candidates = [
    `/usr/local/lsws/lsphp${ver}/bin/php`,
    '/usr/bin/php',
    '/usr/local/lsws/lsphp83/bin/php',
    '/usr/local/lsws/lsphp82/bin/php',
    '/usr/local/lsws/lsphp81/bin/php',
  ];
  return candidates.find((p) => existsSync(p)) || null;
}

async function runWpCli(docRoot, phpVersion = '83', args = []) {
  const wpBin = await resolveWpCliBin();
  const phpCliBin = resolvePhpCliBin(phpVersion);
  const wpEnv = {
    ...process.env,
    PATH: `/usr/local/lsws/lsphp${phpVersion}/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
  };
  return phpCliBin
    ? run(phpCliBin, [wpBin, ...args], { cwd: docRoot, env: wpEnv })
    : run(wpBin, args, { cwd: docRoot, env: wpEnv });
}

export default async function sitesRoutes(app) {
  // All routes require authentication
  app.addHook('preHandler', app.authenticate);

  // ─── List Sites ─────────────────────────────────────────
  app.get('/', async () => {
    return { sites: loadSites() };
  });

  // ─── Get Single Site ────────────────────────────────────
  app.get('/:domain', async (request, reply) => {
    const sites = loadSites();
    const site = sites.find((s) => s.domain === request.params.domain);
    if (!site) return reply.code(404).send({ error: 'Site not found' });
    return site;
  });

  // ─── Create WordPress Site ──────────────────────────────
  app.post('/', async (request, reply) => {
    const {
      domain,
      phpVersion = '83',
      siteTitle = 'My WordPress Site',
      adminUser = 'admin',
      adminEmail = 'admin@' + (request.body?.domain || 'localhost'),
      adminPassword,
      enableWildcard = false,
      enableLSCache = true,
    } = request.body || {};

    if (!domain) {
      return reply.code(400).send({ error: 'Domain is required' });
    }

    const cleanDomain = sanitizeDomain(domain);
    if (!isValidDomain(cleanDomain)) {
      return reply.code(400).send({ error: 'Invalid domain format' });
    }

    const sites = loadSites();
    if (sites.find((s) => s.domain === cleanDomain)) {
      return reply.code(409).send({ error: 'Site already exists' });
    }

    const siteRoot = join(config.webRoot, cleanDomain);
    const docRoot = join(siteRoot, 'public_html');
    const logsDir = join(siteRoot, 'logs');

    try {
      // 1. Create directory structure
      mkdirSync(docRoot, { recursive: true });
      mkdirSync(logsDir, { recursive: true });

      // 2. Generate clean DB credentials (alphanumeric only to avoid shell/SQL escaping issues like ^M)
      const dbName = 'wp_' + cleanDomain.replace(/[^a-z0-9]/g, '_').substring(0, 35);
      const dbUser = 'u_' + cleanDomain.replace(/[^a-z0-9]/g, '_').substring(0, 14);
      const { generatePassword } = await import('../utils/shell.js');
      const dbPass = generatePassword(20, true);

      // 3. Create MariaDB database and user with explicit collation and password update
      await shell(
        `mysql -u root -e "CREATE DATABASE IF NOT EXISTS \\\`${dbName}\\\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci; ` +
        `CREATE USER IF NOT EXISTS '${dbUser}'@'localhost' IDENTIFIED BY '${dbPass}'; ` +
        `ALTER USER '${dbUser}'@'localhost' IDENTIFIED BY '${dbPass}'; ` +
        `GRANT ALL PRIVILEGES ON \\\`${dbName}\\\`.* TO '${dbUser}'@'localhost'; ` +
        `FLUSH PRIVILEGES;" 2>/dev/null || mariadb -u root -e "CREATE DATABASE IF NOT EXISTS \\\`${dbName}\\\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci; CREATE USER IF NOT EXISTS '${dbUser}'@'localhost' IDENTIFIED BY '${dbPass}'; ALTER USER '${dbUser}'@'localhost' IDENTIFIED BY '${dbPass}'; GRANT ALL PRIVILEGES ON \\\`${dbName}\\\`.* TO '${dbUser}'@'localhost'; FLUSH PRIVILEGES;"`
      );

      // 4. Ensure WP-CLI binary exists
      // 4. Ensure WP-CLI & PHP CLI binaries exist
      await resolveWpCliBin();
      const runWp = (args) => runWpCli(docRoot, phpVersion, args);

      // 5. Download and extract WordPress core files
      let downloaded = false;
      try {
        const wpDl = await runWp([
          'core', 'download',
          '--path=' + docRoot,
          '--locale=en_US',
          '--allow-root',
        ]);
        downloaded = wpDl.code === 0 && existsSync(join(docRoot, 'wp-load.php')) && existsSync(join(docRoot, 'wp-admin', 'index.php'));
      } catch {}

      if (!downloaded || !existsSync(join(docRoot, 'wp-load.php')) || !existsSync(join(docRoot, 'wp-admin', 'index.php'))) {
        try {
          const tmpTar = `/tmp/wp_latest_${cleanDomain.replace(/[^a-z0-9]/g, '_')}.tar.gz`;
          await shell(`curl -fsSL -L https://wordpress.org/latest.tar.gz -o "${tmpTar}" && tar -xzf "${tmpTar}" --strip-components=1 -C "${docRoot}" && rm -f "${tmpTar}"`);
        } catch {}
      }

      if (process.platform === 'linux' && (!existsSync(join(docRoot, 'wp-load.php')) || !existsSync(join(docRoot, 'wp-admin', 'index.php')))) {
        return reply.code(500).send({
          error: 'Failed to download/extract WordPress core files',
          details: `wp-load.php or wp-admin/index.php missing in ${docRoot}. Check outbound internet access to wordpress.org or disk space.`,
        });
      }

      // 6. Create wp-config.php
      let configCreated = false;
      try {
        const wpCfg = await runWp([
          'config', 'create',
          '--path=' + docRoot,
          `--dbname=${dbName}`,
          `--dbuser=${dbUser}`,
          `--dbpass=${dbPass}`,
          '--dbhost=localhost',
          '--dbprefix=wp_',
          '--allow-root',
          '--force',
        ]);
        configCreated = wpCfg.code === 0 && existsSync(join(docRoot, 'wp-config.php'));
      } catch {}

      // Fallback / Standard: Write full, production-ready wp-config.php if needed
      if (!configCreated || !existsSync(join(docRoot, 'wp-config.php'))) {
        const fullWpConfig = generateFullWpConfig({
          dbName,
          dbUser,
          dbPass,
          dbHost: 'localhost',
          tablePrefix: 'wp_',
          enableCache: enableLSCache,
        });
        writeFileSync(join(docRoot, 'wp-config.php'), fullWpConfig, 'utf-8');
      } else {
        // Ensure FS_METHOD = 'direct' is set even when wp-cli created wp-config.php
        ensureDirectFsMethod(docRoot);
      }

      // 7. Install WordPress core database tables & Admin user
      const siteAdminUser = adminUser && adminUser.trim() ? adminUser.trim() : 'admin';
      const siteAdminPass = adminPassword && adminPassword.trim() ? adminPassword.trim() : generatePassword(16, true);
      const siteAdminEmail = adminEmail && adminEmail.trim() ? adminEmail.trim() : `admin@${cleanDomain}`;
      const siteTitleStr = siteTitle && siteTitle.trim() ? siteTitle.trim() : cleanDomain;

      try {
        await runWp([
          'core', 'install',
          '--path=' + docRoot,
          `--url=http://${cleanDomain}`,
          `--title=${siteTitleStr}`,
          `--admin_user=${siteAdminUser}`,
          `--admin_email=${siteAdminEmail}`,
          `--admin_password=${siteAdminPass}`,
          '--skip-email',
          '--allow-root',
        ]);
      } catch {}

      // 8. Install LiteSpeed Cache plugin & optimize static cache
      if (enableLSCache) {
        try {
          await runWp([
            'plugin', 'install', 'litespeed-cache',
            '--activate',
            '--path=' + docRoot,
            '--allow-root',
          ]);

          // Configure WP-CLI static optimization
          await runWp(['lscache-param', 'set', 'optm_qs', 'true', '--path=' + docRoot, '--allow-root']);
          await runWp(['lscache-param', 'set', 'cache-ttl_static', '2419200', '--path=' + docRoot, '--allow-root']);
        } catch {}
      }

      // Inject Static Asset Caching headers & MU-Plugin Query String optimizer
      injectStaticAssetHtaccess(docRoot);
      ensureMuPluginCacheOptimizer(docRoot, true);

      // 9. Set up multi-tenant user isolation & systemd cgroups slice
      const systemUser = generateSystemUsername(cleanDomain);
      await ensureSystemUser(systemUser, cleanDomain);
      const defaultLimits = {
        cpuPercent: 100,
        ramMb: 512,
        ramMaxMb: 768,
        diskMb: 5000,
        tasksMax: 150,
        updatedAt: new Date().toISOString(),
      };
      await createOrUpdateSystemdSlice(systemUser, defaultLimits);
      await applyDiskQuota(systemUser, defaultLimits.diskMb);

      // 10. Ensure OLS dual listeners (Default :80 and DefaultHTTPS :443) exist
      ensureOlsListeners();

      // 11. Generate CyberPanel-compatible OLS Virtual Host config with isolated PHP socket & extUser
      const vhostConfDir = join(config.vhostsDir, cleanDomain);
      mkdirSync(vhostConfDir, { recursive: true });

      const vhconfContent = generateCyberpanelVhConf(cleanDomain, docRoot, logsDir, phpVersion, enableWildcard, systemUser);
      const vhconfFilePath = join(vhostConfDir, 'vhconf.conf');
      writeFileSync(vhconfFilePath, vhconfContent);
      if (process.platform === 'linux') {
        await shell(`chmod 755 "${vhostConfDir}" && chmod 644 "${vhconfFilePath}" 2>/dev/null || true`);
      }

      // 12. Add Virtual Host to OLS and map to both port 80 and port 443 listeners
      addVirtualHostToOls(cleanDomain, enableWildcard);

      // 13. Save site record first so isolation/security sees it
      const site = {
        id: crypto.randomUUID(),
        domain: cleanDomain,
        systemUser,
        docRoot,
        phpVersion,
        dbName,
        dbUser,
        ssl: false,
        wildcard: enableWildcard,
        lsCache: enableLSCache,
        status: 'active',
        limits: defaultLimits,
        createdAt: new Date().toISOString(),
        adminUser: siteAdminUser,
        adminPassword: siteAdminPass,
        adminEmail: siteAdminEmail,
      };

      sites.push(site);
      saveSites(sites);

      // 14. Enforce directory security (755/644, wp-content 2775/664, wp-config 600) & restart OpenLiteSpeed
      await enforceDirectorySecurity(cleanDomain, systemUser);
      if (process.platform === 'linux') {
        await shell('systemctl restart lsws 2>/dev/null || systemctl restart openlitespeed 2>/dev/null || /usr/local/lsws/bin/lswsctrl restart 2>/dev/null || true');
      }

      return {
        success: true,
        site,
        credentials: {
          wpAdmin: siteAdminUser,
          wpPassword: siteAdminPass,
          adminEmail: siteAdminEmail,
          dbName,
          dbUser,
          dbPassword: dbPass,
          loginUrl: `http://${cleanDomain}/wp-admin/`,
        },
      };
    } catch (err) {
      return reply.code(500).send({
        error: 'Failed to provision site',
        details: err.message,
      });
    }
  });

  // ─── Delete Site ────────────────────────────────────────
  app.delete('/:domain', async (request, reply) => {
    const { domain } = request.params;
    const { removeFiles = false, removeDatabase = false } = request.query;

    const sites = loadSites();
    const idx = sites.findIndex((s) => s.domain === domain);
    if (idx === -1) return reply.code(404).send({ error: 'Site not found' });

    const site = sites[idx];
    const systemUser = site.systemUser || generateSystemUsername(domain);

    try {
      // Remove Systemd Slice file
      const slicePath = process.platform === 'linux'
        ? `/etc/systemd/system/deols-user-${systemUser}.slice`
        : join(config.dataDir, 'systemd-slices', `deols-user-${systemUser}.slice`);
      if (existsSync(slicePath)) {
        try {
          unlinkSync(slicePath);
          if (process.platform === 'linux') {
            await shell(`systemctl stop deols-user-${systemUser}.slice 2>/dev/null || true`);
            await shell('systemctl daemon-reload 2>/dev/null || true');
          }
        } catch {}
      }

      // Remove OLS vhost config directory
      await shell(`rm -rf ${join(config.vhostsDir, domain)}`);
      // Unmap from all OLS listeners and remove virtual host definition from httpd_config.conf
      removeVirtualHostFromOls(domain);

      // Optionally remove files
      if (removeFiles) {
        await shell(`rm -rf ${join(config.webRoot, domain)}`);
      }

      // Optionally remove database
      if (removeDatabase && site.dbName) {
        await shell(
          `mysql -u root -e "DROP DATABASE IF EXISTS \\\`${site.dbName}\\\`; DROP USER IF EXISTS '${site.dbUser}'@'localhost';"`
        );
      }

      // Restart OLS
      await run(config.bin.lswsctrl, ['restart']);

      // Remove from sites list
      sites.splice(idx, 1);
      saveSites(sites);

      return { success: true, message: `Site ${domain} removed` };
    } catch (err) {
      return reply.code(500).send({ error: 'Failed to delete site', details: err.message });
    }
  });

  // ─── Get Site Resource Limits & Active cgroup Metrics ───
  app.get('/:domain/limits', async (request, reply) => {
    const { domain } = request.params;
    const sites = loadSites();
    const site = sites.find((s) => s.domain === domain);
    if (!site) return reply.code(404).send({ error: 'Site not found' });

    const systemUser = site.systemUser || generateSystemUsername(domain);
    const limits = site.limits || {
      cpuPercent: 100,
      ramMb: 512,
      ramMaxMb: 768,
      diskMb: 5000,
      tasksMax: 150,
      updatedAt: site.createdAt || new Date().toISOString(),
    };

    const metrics = await getRealTimeUserMetrics(systemUser, domain);

    return {
      success: true,
      domain,
      systemUser,
      limits,
      metrics,
    };
  });

  // ─── Update Site Resource Limits (CPU, RAM, Disk Quotas) ─
  app.post('/:domain/limits', async (request, reply) => {
    const { domain } = request.params;
    const body = request.body || {};

    const sites = loadSites();
    const idx = sites.findIndex((s) => s.domain === domain);
    if (idx === -1) return reply.code(404).send({ error: 'Site not found' });

    const site = sites[idx];
    const systemUser = site.systemUser || generateSystemUsername(domain);
    site.systemUser = systemUser;

    // Parse limits supporting both camelCase and snake_case
    const cpuPercent = Math.max(10, Math.min(400, parseInt(body.cpuPercent || body.cpu_percent || 100, 10)));
    const ramMb = Math.max(128, Math.min(65536, parseInt(body.ramMb || body.ram_mb || 512, 10)));
    const ramMaxMb = Math.max(ramMb, Math.min(65536, parseInt(body.ramMaxMb || body.ram_max_mb || Math.round(ramMb * 1.25), 10)));
    const diskMb = Math.max(256, Math.min(1048576, parseInt(body.diskMb || body.disk_mb || 5000, 10)));
    const tasksMax = Math.max(20, Math.min(1000, parseInt(body.tasksMax || body.tasks_max || 150, 10)));

    const newLimits = {
      cpuPercent,
      ramMb,
      ramMaxMb,
      diskMb,
      tasksMax,
      updatedAt: new Date().toISOString(),
    };

    try {
      // 1. Ensure user exists
      await ensureSystemUser(systemUser, domain);

      // 2. Update Systemd Slice
      await createOrUpdateSystemdSlice(systemUser, newLimits);

      // 3. Update Linux ext4 Quotas
      await applyDiskQuota(systemUser, diskMb);

      // 4. Enforce POSIX directory security
      await enforceDirectorySecurity(domain, systemUser);

      // 5. Save updated limits in site metadata
      site.limits = newLimits;
      sites[idx] = site;
      saveSites(sites);

      // 6. Gracefully reload OLS
      const lswsctrl = config.bin?.lswsctrl || join(config.olsRoot, 'bin', 'lswsctrl');
      if (existsSync(lswsctrl)) {
        await shell(`"${lswsctrl}" reload 2>/dev/null || true`);
      } else {
        await shell('systemctl reload lsws 2>/dev/null || true');
      }

      const metrics = await getRealTimeUserMetrics(systemUser, domain);

      return {
        success: true,
        message: `Resource limits and cgroups slice updated for '${domain}'!`,
        domain,
        systemUser,
        limits: newLimits,
        metrics,
      };
    } catch (err) {
      return reply.code(500).send({
        error: 'Failed to update resource limits',
        details: err.message,
      });
    }
  });

  // ─── Repair Permissions (750 / Isolated) ────────────────
  app.post('/:domain/repair-permissions', async (request, reply) => {
    try {
      const sites = loadSites();
      const domain = request.params.domain;
      const site = sites.find((s) => s.domain.toLowerCase() === domain.toLowerCase());
      if (!site) return reply.code(404).send({ error: 'Site not found' });

      const docRoot = site.docRoot || join(config.webRoot, site.domain, 'public_html');

      // Step 1: Find the correct system user (matches user manual check: getent passwd | grep <domain_prefix>)
      const correctUser = await detectSystemUser(site.domain, site);
      let changed = false;
      if (site.siteUser !== correctUser) { site.siteUser = correctUser; changed = true; }
      if (site.systemUser !== correctUser) { site.systemUser = correctUser; changed = true; }
      if (changed) saveSites(sites);

      // Ensure user exists on Linux OS
      await ensureSystemUser(correctUser, site.domain);

      // Ensure wp-config.php has complete, standard WordPress configuration code
      const wpConfigResult = ensureFullWpConfigFile(docRoot, site);

      // Step 2 & 3: Assign ownership YOUR_CORRECT_USER:www-data, chmod 755 dirs, chmod 644 files, chmod 600 wp-config.php
      const repairResult = await enforceDirectorySecurity(site.domain, correctUser);

      // Ensure OpenLiteSpeed vhconf.conf has extUser and extGroup configured for this site user
      const vhostConfDir = join(config.vhostsDir, site.domain);
      const vhconfPath = join(vhostConfDir, 'vhconf.conf');

      if (existsSync(vhconfPath)) {
        let vhconf = readFileSync(vhconfPath, 'utf-8');
        if (!vhconf.includes('extUser') && correctUser) {
          vhconf = vhconf.replace(
            /(extprocessor\s+lsphp\w+\s*\{[^}]*instances\s+\d+)/s,
            `$1\n  extUser                 ${correctUser}\n  extGroup                www-data`
          );
          writeFileSync(vhconfPath, vhconf, 'utf-8');
        }
      }

      // Step 4: Restart OpenLiteSpeed (systemctl restart lsws)
      let olsActive = true;
      if (process.platform === 'linux') {
        await shell('systemctl restart lsws 2>/dev/null || systemctl restart openlitespeed 2>/dev/null || /usr/local/lsws/bin/lswsctrl restart 2>/dev/null || true');
        const statusRes = await shell('systemctl is-active lsws 2>/dev/null || systemctl is-active openlitespeed 2>/dev/null || echo "active"');
        olsActive = statusRes.stdout.trim() === 'active';
      }

      return {
        success: true,
        message: `Permissions repaired (750 / Isolated): user '${correctUser}' assigned with group 'www-data', chmod 600 on wp-config.php, full config verified, and OpenLiteSpeed restarted.`,
        user: correctUser,
        group: 'www-data',
        olsActive,
        wpConfigUpgraded: wpConfigResult.upgraded || wpConfigResult.created,
        details: repairResult,
      };
    } catch (err) {
      return reply.code(500).send({
        error: 'Failed to repair permissions',
        details: err.message,
      });
    }
  });

  // ─── Regenerate / Upgrade wp-config.php to Full Config ────
  app.post('/:domain/wp-config/regenerate', async (request, reply) => {
    try {
      const sites = loadSites();
      const domain = request.params.domain;
      const site = sites.find((s) => s.domain.toLowerCase() === domain.toLowerCase());
      if (!site) return reply.code(404).send({ error: 'Site not found' });

      const docRoot = site.docRoot || join(config.webRoot, site.domain, 'public_html');
      const result = ensureFullWpConfigFile(docRoot, site);

      // Re-apply chmod 600
      const wpConfigPath = join(docRoot, 'wp-config.php');
      if (existsSync(wpConfigPath) && process.platform === 'linux') {
        await shell(`chmod 600 "${wpConfigPath}" 2>/dev/null || true`);
      }

      return {
        success: true,
        message: `wp-config.php upgraded with complete production configuration for '${domain}'`,
        ...result,
      };
    } catch (err) {
      return reply.code(500).send({ error: 'Failed to regenerate wp-config.php', details: err.message });
    }
  });

  // ─── Fix WordPress Plugin Install / Delete Permissions ───
  app.post('/:domain/fix-plugin-permissions', async (request, reply) => {
    try {
      const sites = loadSites();
      const domain = request.params.domain;
      const site = sites.find((s) => s.domain.toLowerCase() === domain.toLowerCase());
      if (!site) return reply.code(404).send({ error: 'Site not found' });

      const correctUser = await detectSystemUser(site.domain, site);
      let changed = false;
      if (site.siteUser !== correctUser) { site.siteUser = correctUser; changed = true; }
      if (site.systemUser !== correctUser) { site.systemUser = correctUser; changed = true; }
      if (changed) saveSites(sites);

      const siteDir = site.docRoot ? dirname(site.docRoot) : join(config.webRoot, site.domain);
      const result = await fixWordPressPluginPermissions(site.domain, correctUser, siteDir);

      if (!result.success) {
        return reply.code(500).send({ error: result.error || 'Failed to fix plugin permissions' });
      }

      return {
        success: true,
        message: `Plugin install/delete permissions fixed for '${site.domain}' (user: '${result.user}', group: 'www-data', wp-content dirs: 2775, files: 664, FS_METHOD: direct).`,
        ...result,
      };
    } catch (err) {
      return reply.code(500).send({
        error: 'Failed to fix plugin permissions',
        details: err.message,
      });
    }
  });

  // ─── Repair WordPress Core Files & OLS VHost Mapping ───
  app.post('/:domain/repair-core', async (request, reply) => {
    try {
      const sites = loadSites();
      const domain = request.params.domain;
      const site = sites.find((s) => s.domain.toLowerCase() === domain.toLowerCase());
      if (!site) return reply.code(404).send({ error: 'Site not found' });

      const cleanDomain = site.domain;
      const siteRoot = site.docRoot ? dirname(site.docRoot) : join(config.webRoot, cleanDomain);
      const docRoot = site.docRoot || join(siteRoot, 'public_html');
      const logsDir = join(siteRoot, 'logs');
      mkdirSync(docRoot, { recursive: true });
      mkdirSync(logsDir, { recursive: true });

      // 1. Download/restore missing WordPress core files without overwriting wp-content or wp-config.php
      if (process.platform === 'linux' && (!existsSync(join(docRoot, 'wp-admin', 'index.php')) || !existsSync(join(docRoot, 'wp-load.php')))) {
        const tmpTar = `/tmp/wp_repair_${cleanDomain.replace(/[^a-z0-9]/g, '_')}.tar.gz`;
        const tmpDir = `/tmp/wp_repair_${cleanDomain.replace(/[^a-z0-9]/g, '_')}`;
        await shell(
          `curl -fsSL -L https://wordpress.org/latest.tar.gz -o "${tmpTar}" && ` +
          `mkdir -p "${tmpDir}" && tar -xzf "${tmpTar}" --strip-components=1 -C "${tmpDir}" && ` +
          `cp -rn "${tmpDir}/." "${docRoot}/" && ` +
          `rm -rf "${tmpTar}" "${tmpDir}"`
        );
      }

      // 2. Ensure wp-config.php is complete
      ensureFullWpConfigFile(docRoot, site);
      ensureDirectFsMethod(docRoot);

      // 3. Ensure OLS listeners, vhconf.conf, and httpd_config.conf mapping exist
      const correctUser = await detectSystemUser(cleanDomain, site);
      ensureOlsListeners();
      const vhostConfDir = join(config.vhostsDir, cleanDomain);
      mkdirSync(vhostConfDir, { recursive: true });
      const vhconfPath = join(vhostConfDir, 'vhconf.conf');
      if (!existsSync(vhconfPath)) {
        const vhconfContent = generateCyberpanelVhConf(cleanDomain, docRoot, logsDir, site.phpVersion || '83', site.wildcard, correctUser);
        writeFileSync(vhconfPath, vhconfContent);
      }
      if (process.platform === 'linux') {
        await shell(`chmod 755 "${vhostConfDir}" && chmod 644 "${vhconfPath}" 2>/dev/null || true`);
      }
      addVirtualHostToOls(cleanDomain, Boolean(site.wildcard));
      if (site.ssl) {
        updateVirtualHostSSL(cleanDomain, Boolean(site.wildcard));
      }

      // 4. Enforce permissions & restart OLS
      await enforceDirectorySecurity(cleanDomain, correctUser);

      return {
        success: true,
        message: `WordPress core files, OLS vhost mapping, and permissions repaired for '${cleanDomain}'.`,
      };
    } catch (err) {
      return reply.code(500).send({ error: 'Failed to repair WordPress core & vhost', details: err.message });
    }
  });

  // ─── Fix WordPress Redis / Object Cache Connection ──────
  app.post('/:domain/fix-redis', async (request, reply) => {
    try {
      const sites = loadSites();
      const site = sites.find((s) => s.domain.toLowerCase() === request.params.domain.toLowerCase());
      if (!site) return reply.code(404).send({ error: 'Site not found' });

      const { mode = 'disable' } = request.body || {};
      const docRoot = site.docRoot || join(config.webRoot, site.domain, 'public_html');
      const objectCacheFile = join(docRoot, 'wp-content', 'object-cache.php');
      const wpConfigPath = join(docRoot, 'wp-config.php');

      if (mode === 'disable') {
        let dropInDisabled = false;
        if (existsSync(objectCacheFile)) {
          renameSync(objectCacheFile, `${objectCacheFile}.disabled_${Date.now()}`);
          dropInDisabled = true;
        }

        if (existsSync(wpConfigPath)) {
          let cfg = readFileSync(wpConfigPath, 'utf-8');
          // Remove old WP_REDIS_CONFIG block or individual WP_REDIS_* defines
          cfg = cfg.replace(/define\(\s*['"]WP_REDIS_CONFIG['"]\s*,\s*\[[\s\S]*?\]\s*\);\s*/g, '');
          cfg = cfg.replace(/define\(\s*['"]WP_REDIS_(?:HOST|PORT|PASSWORD|DATABASE|SCHEME|CLIENT|TIMEOUT|READ_TIMEOUT|DISABLED)['"][^;]*;\s*/g, '');
          writeFileSync(wpConfigPath, cfg, 'utf-8');
        }

        return {
          success: true,
          mode: 'disable',
          dropInDisabled,
          message: dropInDisabled
            ? `Disabled broken Redis drop-in (object-cache.php) and cleaned wp-config.php for '${site.domain}'. Site should load immediately!`
            : `Cleaned Redis config in wp-config.php for '${site.domain}' (no object-cache.php drop-in found).`,
        };
      }

      // mode === 'repair': Ensure local redis-server + lsphp-redis are running & configure WP_REDIS_CONFIG at top of wp-config.php
      if (process.platform === 'linux') {
        await shell(
          '(systemctl is-active --quiet redis-server || systemctl is-active --quiet redis) || ' +
          '(DEBIAN_FRONTEND=noninteractive apt-get update -qq && apt-get install -y -qq redis-server && systemctl enable --now redis-server) 2>/dev/null || true'
        );
        const phpVer = site.phpVersion || '83';
        await shell(`DEBIAN_FRONTEND=noninteractive apt-get install -y -qq lsphp${phpVer}-redis 2>/dev/null || true`);
        await shell('redis-cli FLUSHALL 2>/dev/null || true');
      }

      if (existsSync(wpConfigPath)) {
        let cfg = readFileSync(wpConfigPath, 'utf-8');
        // Strip any existing WP_REDIS_CONFIG or WP_REDIS_* defines
        cfg = cfg.replace(/define\(\s*['"]WP_REDIS_CONFIG['"]\s*,\s*\[[\s\S]*?\]\s*\);\s*/g, '');
        cfg = cfg.replace(/define\(\s*['"]WP_REDIS_(?:HOST|PORT|PASSWORD|DATABASE|SCHEME|CLIENT|TIMEOUT|READ_TIMEOUT|DISABLED)['"][^;]*;\s*/g, '');

        const redisConfigBlock = `
// DEOLS Local Redis Configuration (Object Cache Pro / Redis Object Cache)
define( 'WP_REDIS_CONFIG', [
    'token' => 'deols-local-redis',
    'host' => '127.0.0.1',
    'port' => 6379,
    'database' => 0,
    'timeout' => 1.0,
    'read_timeout' => 1.0,
    'split_alloptions' => true,
    'debug' => false,
] );
define( 'WP_REDIS_HOST', '127.0.0.1' );
define( 'WP_REDIS_PORT', 6379 );
`;
        cfg = cfg.replace(/^<\?php\s*/i, `<?php\n${redisConfigBlock}\n`);
        writeFileSync(wpConfigPath, cfg, 'utf-8');
        if (process.platform === 'linux') {
          await shell(`chmod 600 "${wpConfigPath}" 2>/dev/null || true`);
        }
      }

      if (process.platform === 'linux') {
        await shell('systemctl restart lsws 2>/dev/null || /usr/local/lsws/bin/lswsctrl restart 2>/dev/null || true');
      }

      return {
        success: true,
        mode: 'repair',
        message: `Local Redis server verified/started and WP_REDIS_CONFIG configured at top of wp-config.php for '${site.domain}' (127.0.0.1:6379).`,
      };
    } catch (err) {
      return reply.code(500).send({ error: 'Failed to fix Redis connection', details: err.message });
    }
  });

  // ─── Reset Full WordPress Site (Keep Admin Login & Default WP) ───
  app.post('/:domain/reset-wp', async (request, reply) => {
    try {
      const sites = loadSites();
      const idx = sites.findIndex((s) => s.domain.toLowerCase() === request.params.domain.toLowerCase());
      if (idx === -1) return reply.code(404).send({ error: 'Site not found' });

      const site = sites[idx];
      const cleanDomain = site.domain;
      const { confirmText, confirmDomain } = request.body || {};

      if (
        String(confirmText || '').trim().toLowerCase() !== 'delete' ||
        String(confirmDomain || '').trim().toLowerCase() !== cleanDomain.toLowerCase()
      ) {
        return reply.code(400).send({
          error: `Confirmation failed: please type 'delete' and the exact domain '${cleanDomain}' to reset WordPress.`,
        });
      }

      const docRoot = site.docRoot || join(config.webRoot, cleanDomain, 'public_html');
      const wpConfigPath = join(docRoot, 'wp-config.php');

      // 1. Preserve DB credentials from existing wp-config.php or site record
      const { generatePassword } = await import('../utils/shell.js');
      let dbName = site.dbName || ('wp_' + cleanDomain.replace(/[^a-z0-9]/g, '_').substring(0, 35));
      let dbUser = site.dbUser || ('u_' + cleanDomain.replace(/[^a-z0-9]/g, '_').substring(0, 14));
      let dbPass = generatePassword(20, true);
      let dbHost = 'localhost';

      if (existsSync(wpConfigPath)) {
        try {
          const parsed = parseWpConfig(readFileSync(wpConfigPath, 'utf-8'));
          if (parsed.dbName) dbName = parsed.dbName;
          if (parsed.dbUser) dbUser = parsed.dbUser;
          if (parsed.dbPass) dbPass = parsed.dbPass;
          if (parsed.dbHost) dbHost = parsed.dbHost;
        } catch {}
      }

      // 2. Preserve existing Admin Login info (from sites.json or live WP database)
      let adminUser = site.adminUser;
      let adminEmail = site.adminEmail;
      let adminPassword = site.adminPassword;

      if ((!adminUser || !adminEmail) && existsSync(join(docRoot, 'wp-load.php'))) {
        try {
          const uRes = await runWpCli(docRoot, site.phpVersion || '83', [
            'user', 'list',
            '--role=administrator',
            '--format=json',
            '--fields=user_login,user_email',
            `--path=${docRoot}`,
            '--allow-root',
          ]);
          if (uRes.code === 0 && uRes.stdout) {
            const admins = JSON.parse(uRes.stdout);
            if (Array.isArray(admins) && admins.length > 0) {
              if (!adminUser) adminUser = admins[0].user_login;
              if (!adminEmail) adminEmail = admins[0].user_email;
            }
          }
        } catch {}
      }

      adminUser = (adminUser && adminUser.trim()) ? adminUser.trim() : 'admin';
      adminEmail = (adminEmail && adminEmail.trim()) ? adminEmail.trim() : `admin@${cleanDomain}`;
      adminPassword = (adminPassword && adminPassword.trim()) ? adminPassword.trim() : generatePassword(16, true);

      // 3. Wipe public_html & restore fresh default WordPress core files
      if (process.platform === 'linux') {
        await shell(`rm -rf "${docRoot}"/* "${docRoot}"/.[!.]* "${docRoot}"/..?* 2>/dev/null || true`);
        mkdirSync(docRoot, { recursive: true });

        const wpDl = await runWpCli(docRoot, site.phpVersion || '83', [
          'core', 'download',
          `--path=${docRoot}`,
          '--locale=en_US',
          '--allow-root',
        ]);

        if (wpDl.code !== 0 || !existsSync(join(docRoot, 'wp-load.php'))) {
          const tmpTar = `/tmp/wp_reset_${cleanDomain.replace(/[^a-z0-9]/g, '_')}.tar.gz`;
          await shell(`curl -fsSL -L https://wordpress.org/latest.tar.gz -o "${tmpTar}" && tar -xzf "${tmpTar}" --strip-components=1 -C "${docRoot}" && rm -f "${tmpTar}"`);
        }

        if (!existsSync(join(docRoot, 'wp-load.php')) || !existsSync(join(docRoot, 'wp-admin', 'index.php'))) {
          return reply.code(500).send({ error: 'Failed to download fresh WordPress core files during reset' });
        }

        // 4. Reset MariaDB database cleanly (drop & recreate) and ensure DB user privileges
        await shell(
          `mysql -u root -e "DROP DATABASE IF EXISTS \\\`${dbName}\\\`; ` +
          `CREATE DATABASE \\\`${dbName}\\\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci; ` +
          `CREATE USER IF NOT EXISTS '${dbUser}'@'localhost' IDENTIFIED BY '${dbPass}'; ` +
          `ALTER USER '${dbUser}'@'localhost' IDENTIFIED BY '${dbPass}'; ` +
          `GRANT ALL PRIVILEGES ON \\\`${dbName}\\\`.* TO '${dbUser}'@'localhost'; ` +
          `FLUSH PRIVILEGES;" 2>/dev/null || mariadb -u root -e "DROP DATABASE IF EXISTS \\\`${dbName}\\\`; CREATE DATABASE \\\`${dbName}\\\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci; CREATE USER IF NOT EXISTS '${dbUser}'@'localhost' IDENTIFIED BY '${dbPass}'; ALTER USER '${dbUser}'@'localhost' IDENTIFIED BY '${dbPass}'; GRANT ALL PRIVILEGES ON \\\`${dbName}\\\`.* TO '${dbUser}'@'localhost'; FLUSH PRIVILEGES;"`
        );
      } else {
        mkdirSync(docRoot, { recursive: true });
      }

      // 5. Write clean, full standard wp-config.php with preserved DB credentials
      const fullWpConfig = generateFullWpConfig({
        dbName,
        dbUser,
        dbPass,
        dbHost,
        tablePrefix: 'wp_',
        enableCache: Boolean(site.lsCache),
      });
      writeFileSync(wpConfigPath, fullWpConfig, 'utf-8');
      ensureDirectFsMethod(docRoot);

      // 6. Run fresh WordPress core install keeping the preserved Admin Login
      const siteUrl = `${site.ssl ? 'https' : 'http'}://${cleanDomain}`;
      if (process.platform === 'linux') {
        const installRes = await runWpCli(docRoot, site.phpVersion || '83', [
          'core', 'install',
          `--path=${docRoot}`,
          `--url=${siteUrl}`,
          `--title=${cleanDomain}`,
          `--admin_user=${adminUser}`,
          `--admin_email=${adminEmail}`,
          `--admin_password=${adminPassword}`,
          '--skip-email',
          '--allow-root',
        ]);

        if (installRes.code !== 0) {
          return reply.code(500).send({
            error: 'WordPress core files reset, but database installation failed',
            details: installRes.stderr || installRes.stdout,
          });
        }
      }

      // 7. Re-apply standard WordPress .htaccess & permissions
      injectStaticAssetHtaccess(docRoot);
      const correctUser = await detectSystemUser(cleanDomain, site);
      await enforceDirectorySecurity(cleanDomain, correctUser);

      // 8. Update site record
      sites[idx].dbName = dbName;
      sites[idx].dbUser = dbUser;
      sites[idx].adminUser = adminUser;
      sites[idx].adminEmail = adminEmail;
      sites[idx].adminPassword = adminPassword;
      saveSites(sites);

      return {
        success: true,
        message: `WordPress site '${cleanDomain}' reset to clean default WordPress while keeping admin login '${adminUser}'!`,
        credentials: {
          wpAdmin: adminUser,
          wpPassword: adminPassword,
          adminEmail,
          loginUrl: `${siteUrl}/wp-admin/`,
        },
      };
    } catch (err) {
      return reply.code(500).send({ error: 'Failed to reset WordPress site', details: err.message });
    }
  });

  // ─── WordPress Admin Users: List ────────────────────────
  app.get('/:domain/wp-users', async (request, reply) => {
    try {
      const sites = loadSites();
      const site = sites.find((s) => s.domain.toLowerCase() === request.params.domain.toLowerCase());
      if (!site) return reply.code(404).send({ error: 'Site not found' });

      const docRoot = site.docRoot || join(config.webRoot, site.domain, 'public_html');
      if (!existsSync(join(docRoot, 'wp-load.php'))) {
        return { success: true, users: [], warning: 'WordPress is not installed in this document root yet.' };
      }

      const res = await runWpCli(docRoot, site.phpVersion || '83', [
        'user', 'list',
        '--format=json',
        '--fields=ID,user_login,user_email,display_name,roles',
        `--path=${docRoot}`,
        '--allow-root',
      ]);

      if (res.code !== 0) {
        return reply.code(500).send({ error: 'Failed to list WordPress users', details: res.stderr || res.stdout });
      }

      let users = [];
      try {
        users = JSON.parse(res.stdout || '[]');
      } catch {
        users = [];
      }

      return { success: true, users };
    } catch (err) {
      return reply.code(500).send({ error: 'Failed to list WordPress users', details: err.message });
    }
  });

  // ─── WordPress Admin Users: Create ──────────────────────
  app.post('/:domain/wp-users', async (request, reply) => {
    try {
      const sites = loadSites();
      const site = sites.find((s) => s.domain.toLowerCase() === request.params.domain.toLowerCase());
      if (!site) return reply.code(404).send({ error: 'Site not found' });

      const { username, email, password, role = 'administrator' } = request.body || {};
      if (!username || !email || !password) {
        return reply.code(400).send({ error: 'Username, email, and password are required' });
      }

      const cleanUser = username.trim().replace(/[^a-zA-Z0-9._-]/g, '');
      if (!cleanUser) return reply.code(400).send({ error: 'Invalid username' });
      if (password.length < 6) return reply.code(400).send({ error: 'Password must be at least 6 characters' });

      const allowedRoles = ['administrator', 'editor', 'author', 'contributor', 'subscriber'];
      const safeRole = allowedRoles.includes(role) ? role : 'administrator';

      const docRoot = site.docRoot || join(config.webRoot, site.domain, 'public_html');
      const res = await runWpCli(docRoot, site.phpVersion || '83', [
        'user', 'create',
        cleanUser,
        email.trim(),
        `--role=${safeRole}`,
        `--user_pass=${password}`,
        `--path=${docRoot}`,
        '--allow-root',
      ]);

      if (res.code !== 0) {
        return reply.code(400).send({
          error: 'Failed to create WordPress user',
          details: res.stderr || res.stdout,
        });
      }

      return {
        success: true,
        message: `WordPress user '${cleanUser}' (${safeRole}) created successfully!`,
        user: { username: cleanUser, email: email.trim(), role: safeRole },
      };
    } catch (err) {
      return reply.code(500).send({ error: 'Failed to create WordPress user', details: err.message });
    }
  });

  // ─── WordPress Admin Users: Edit Password ───────────────
  app.put('/:domain/wp-users/:userId/password', async (request, reply) => {
    try {
      const sites = loadSites();
      const idx = sites.findIndex((s) => s.domain.toLowerCase() === request.params.domain.toLowerCase());
      if (idx === -1) return reply.code(404).send({ error: 'Site not found' });

      const site = sites[idx];
      const { userId } = request.params;
      const { password, username } = request.body || {};

      if (!password || password.length < 6) {
        return reply.code(400).send({ error: 'Password must be at least 6 characters' });
      }

      const targetUser = String(userId).replace(/[^a-zA-Z0-9._-]/g, '');
      const docRoot = site.docRoot || join(config.webRoot, site.domain, 'public_html');

      const res = await runWpCli(docRoot, site.phpVersion || '83', [
        'user', 'update',
        targetUser,
        `--user_pass=${password}`,
        `--path=${docRoot}`,
        '--allow-root',
      ]);

      if (res.code !== 0) {
        return reply.code(400).send({
          error: 'Failed to update WordPress user password',
          details: res.stderr || res.stdout,
        });
      }

      if (username && site.adminUser && username === site.adminUser) {
        sites[idx].adminPassword = password;
        saveSites(sites);
      }

      return {
        success: true,
        message: `Password updated successfully for WordPress user '${username || targetUser}'!`,
      };
    } catch (err) {
      return reply.code(500).send({ error: 'Failed to update WordPress user password', details: err.message });
    }
  });

  // ─── Site Backups: List ──────────────────────────────────
  app.get('/:domain/backups', async (request, reply) => {
    try {
      const { domain } = request.params;
      const backups = await listSiteBackups(domain);
      return { success: true, backups };
    } catch (err) {
      return reply.code(500).send({ error: 'Failed to list backups', details: err.message });
    }
  });

  // ─── Site Backups: Create ────────────────────────────────
  app.post('/:domain/backups', async (request, reply) => {
    try {
      const { domain } = request.params;
      const backup = await createSiteBackup(domain);
      return { success: true, message: `Backup created successfully for '${domain}'`, backup };
    } catch (err) {
      return reply.code(500).send({ error: 'Failed to create backup', details: err.message });
    }
  });

  // ─── Site Backups: Download ──────────────────────────────
  app.get('/:domain/backups/:filename/download', async (request, reply) => {
    try {
      const { domain, filename } = request.params;
      const filePath = getSiteBackupFilePath(domain, filename);
      const stream = createReadStream(filePath);
      reply.header('Content-Disposition', `attachment; filename="${filename}"`);
      reply.header('Content-Type', 'application/gzip');
      return reply.send(stream);
    } catch (err) {
      return reply.code(404).send({ error: 'Backup file not found', details: err.message });
    }
  });

  // ─── Site Backups: Restore ───────────────────────────────
  app.post('/:domain/backups/:filename/restore', async (request, reply) => {
    try {
      const { domain, filename } = request.params;
      const result = await restoreSiteBackup(domain, filename);
      return result;
    } catch (err) {
      return reply.code(500).send({ error: 'Failed to restore backup', details: err.message });
    }
  });

  // ─── Site Backups: Delete ────────────────────────────────
  app.delete('/:domain/backups/:filename', async (request, reply) => {
    try {
      const { domain, filename } = request.params;
      const result = await deleteSiteBackup(domain, filename);
      return result;
    } catch (err) {
      return reply.code(500).send({ error: 'Failed to delete backup', details: err.message });
    }
  });

  // ─── Toggle Site Status ────────────────────────────────
  app.put('/:domain/status', async (request, reply) => {
    const { status } = request.body || {};
    if (!['active', 'suspended'].includes(status)) {
      return reply.code(400).send({ error: 'Invalid status' });
    }

    const sites = loadSites();
    const idx = sites.findIndex((s) => s.domain === request.params.domain);
    if (idx === -1) return reply.code(404).send({ error: 'Site not found' });

    sites[idx].status = status;
    saveSites(sites);

    return { success: true, site: sites[idx] };
  });

  // ─── Site Full Details (For Management Dashboard) ────────
  app.get('/:domain/details', async (request, reply) => {
    const sites = loadSites();
    const site = sites.find((s) => s.domain === request.params.domain);
    if (!site) return reply.code(404).send({ error: 'Site not found' });

    let serverIp = '127.0.0.1';
    try {
      const res = await shell("hostname -I 2>/dev/null | awk '{print $1}'");
      serverIp = res.stdout.trim() || '127.0.0.1';
    } catch {}

    const cleanUser = site.siteUser || site.domain.replace(/[^a-z0-9]/gi, '').substring(0, 16);
    const docRoot = site.docRoot || join(config.webRoot, site.domain, 'public_html');
    const vhconfPath = join(config.vhostsDir, site.domain, 'vhconf.conf');

    return {
      domain: site.domain,
      siteUser: cleanUser,
      serverIp,
      rootDirectory: site.domain,
      docRoot,
      phpVersion: site.phpVersion || '83',
      ssl: !!site.ssl,
      wildcard: !!site.wildcard,
      dbName: site.dbName || `wp_${site.domain.replace(/[^a-z0-9]/gi, '_')}`,
      dbUser: site.dbUser || `u_${site.domain.replace(/[^a-z0-9]/gi, '').substring(0, 10)}`,
      dbHost: 'localhost:3306',
      status: site.status || 'active',
      createdAt: site.createdAt || new Date().toISOString(),
      vhconfPath,
      vhconfExists: existsSync(vhconfPath),
    };
  });

  // ─── Get Virtual Host Config (vhconf.conf) ──────────────
  app.get('/:domain/vhost', async (request, reply) => {
    const { domain } = request.params;
    const vh = getVirtualHostConfig(domain);
    return {
      domain,
      vhconfPath: vh.vhconfPath,
      content: vh.vhconfContent || '',
      exists: existsSync(vh.vhconfPath),
    };
  });

  // ─── Update Virtual Host Config & Reload OLS ────────────
  app.put('/:domain/vhost', async (request, reply) => {
    const { domain } = request.params;
    const { content } = request.body || {};
    if (typeof content !== 'string') {
      return reply.code(400).send({ error: 'Configuration content is required' });
    }

    const vhconfDir = join(config.vhostsDir, domain);
    if (!existsSync(vhconfDir)) mkdirSync(vhconfDir, { recursive: true });
    const vhconfPath = join(vhconfDir, 'vhconf.conf');

    try {
      writeFileSync(vhconfPath, content, 'utf-8');
      const lswsctrl = config.bin?.lswsctrl || join(config.olsRoot, 'bin', 'lswsctrl');
      if (existsSync(lswsctrl)) {
        await shell(`"${lswsctrl}" reload`);
      } else {
        await shell('systemctl reload lsws 2>/dev/null || systemctl restart lsws 2>/dev/null || true');
      }

      return {
        success: true,
        message: 'OpenLiteSpeed Virtual Host configuration saved and reloaded (zero downtime)!',
        vhconfPath,
      };
    } catch (err) {
      return reply.code(500).send({ error: 'Failed to write vhconf.conf', details: err.message });
    }
  });

  // ─── Update Site Domain Settings (PHP version, docRoot) ─
  app.put('/:domain/settings', async (request, reply) => {
    const { domain } = request.params;
    const { phpVersion, rootDirectory } = request.body || {};

    const sites = loadSites();
    const idx = sites.findIndex((s) => s.domain === domain);
    if (idx === -1) return reply.code(404).send({ error: 'Site not found' });

    if (phpVersion) sites[idx].phpVersion = phpVersion;
    if (rootDirectory) {
      sites[idx].docRoot = join(config.webRoot, rootDirectory, 'public_html');
    }
    saveSites(sites);

    if (phpVersion) {
      const vhconfPath = join(config.vhostsDir, domain, 'vhconf.conf');
      if (existsSync(vhconfPath)) {
        try {
          let conf = readFileSync(vhconfPath, 'utf-8');
          conf = conf.replace(/path\s+\$SERVER_ROOT\/lsphp\d+\/bin\/lsphp/g, `path                    $SERVER_ROOT/lsphp${phpVersion}/bin/lsphp`);
          conf = conf.replace(/type\s+lsapi:lsphp\d+/g, `type                    lsapi:lsphp${phpVersion}`);
          writeFileSync(vhconfPath, conf, 'utf-8');
          await shell('systemctl reload lsws 2>/dev/null || true');
        } catch {}
      }
    }

    return {
      success: true,
      message: 'Domain and OpenLiteSpeed settings updated successfully!',
      site: sites[idx],
    };
  });

  // ─── Update Site User Password ──────────────────────────
  app.post('/:domain/user-password', async (request, reply) => {
    const { domain } = request.params;
    const { password } = request.body || {};
    if (!password || password.length < 6) {
      return reply.code(400).send({ error: 'Password must be at least 6 characters' });
    }

    const sites = loadSites();
    const idx = sites.findIndex((s) => s.domain === domain);
    if (idx === -1) return reply.code(404).send({ error: 'Site not found' });

    sites[idx].sitePassword = password;
    saveSites(sites);

    const siteUser = sites[idx].siteUser || domain.replace(/[^a-z0-9]/gi, '').substring(0, 16);
    try {
      await shell(`echo "${siteUser}:${password}" | chpasswd 2>/dev/null || true`);
    } catch {}

    return {
      success: true,
      message: `Password for site user '${siteUser}' updated successfully!`,
    };
  });

  // ─── Site Error & Access Logs ───────────────────────────
  app.get('/:domain/logs', async (request, reply) => {
    const { domain } = request.params;
    const { type = 'error' } = request.query;

    const logPath = type === 'access'
      ? join(config.webRoot, domain, 'logs', 'access.log')
      : join(config.webRoot, domain, 'logs', 'error.log');

    let lines = '';
    if (existsSync(logPath)) {
      try {
        const res = await shell(`tail -n 150 "${logPath}" 2>/dev/null`);
        lines = res.stdout || '';
      } catch {
        lines = 'Unable to read log file.';
      }
    } else {
      lines = `Log file not found at: ${logPath}\nNo requests logged yet or site was recently provisioned.`;
    }

    return { domain, type, path: logPath, lines };
  });

  // ─── Clear Site Logs ────────────────────────────────────
  app.post('/:domain/logs/clear', async (request, reply) => {
    const { domain } = request.params;
    const { type = 'both' } = request.body || {};

    const errorLog = join(config.webRoot, domain, 'logs', 'error.log');
    const accessLog = join(config.webRoot, domain, 'logs', 'access.log');

    try {
      if (type === 'error' || type === 'both') {
        if (existsSync(errorLog)) writeFileSync(errorLog, '');
      }
      if (type === 'access' || type === 'both') {
        if (existsSync(accessLog)) writeFileSync(accessLog, '');
      }
      return { success: true, message: 'Logs cleared successfully' };
    } catch (err) {
      return reply.code(500).send({ error: 'Failed to clear logs', details: err.message });
    }
  });

  // ─── Purge Site LSCache ──────────────────────────────────
  app.post('/:domain/cache/purge', async (request, reply) => {
    const { domain } = request.params;
    try {
      await shell(`rm -rf /tmp/lscache/${domain}/* /usr/local/lsws/cachedata/${domain}/* 2>/dev/null || true`);
      return {
        success: true,
        message: `LiteSpeed Cache (LSCache) for '${domain}' successfully purged!`,
      };
    } catch (err) {
      return reply.code(500).send({ error: 'Failed to purge cache', details: err.message });
    }
  });

  // ─── Trigger WordPress WP-Cron ──────────────────────────
  app.post('/:domain/wp-cron', async (request, reply) => {
    const { domain } = request.params;
    try {
      const res = await shell(`curl -s -k -L -m 10 "https://127.0.0.1/wp-cron.php?doing_wp_cron" -H "Host: ${domain}" 2>&1 || curl -s -k -L -m 10 "http://127.0.0.1/wp-cron.php?doing_wp_cron" -H "Host: ${domain}" 2>&1`);
      return {
        success: true,
        message: `WordPress WP-Cron background task executed for '${domain}'!`,
        output: res.stdout || 'WP-Cron executed.',
      };
    } catch (err) {
      return reply.code(500).send({ error: 'WP-Cron execution failed', details: err.message });
    }
  });

  // ─── Repair & Optimize Database ─────────────────────────
  app.post('/:domain/db/repair', async (request, reply) => {
    const { domain } = request.params;
    const sites = loadSites();
    const site = sites.find((s) => s.domain === domain);
    const siteRoot = join(config.webRoot, domain);
    const docRoot = join(siteRoot, 'public_html');
    const wpConfigPath = join(docRoot, 'wp-config.php');

    let dbName = site?.dbName;
    if (!dbName && existsSync(wpConfigPath)) {
      try {
        const text = readFileSync(wpConfigPath, 'utf-8');
        const match = text.match(/define\(\s*['"]DB_NAME['"]\s*,\s*['"]([^'"]+)['"]\s*\);/);
        if (match) dbName = match[1];
      } catch {}
    }

    if (!dbName) return reply.code(400).send({ error: 'No database associated with this site' });

    try {
      const res = await shell(`mysqlcheck -u root --auto-repair --optimize --databases "${dbName}" 2>&1`);
      return {
        success: true,
        message: `Database '${dbName}' repaired and optimized successfully!`,
        output: res.stdout,
      };
    } catch (err) {
      return reply.code(500).send({ error: 'Database repair failed', details: err.message });
    }
  });

  // ─── Fix & Resync Site Database Connection ──────────────
  app.post('/:domain/db/fix-connection', async (request, reply) => {
    const { domain } = request.params;
    const { newPassword } = request.body || {};
    const siteRoot = join(config.webRoot, domain);
    const docRoot = join(siteRoot, 'public_html');
    const wpConfigPath = join(docRoot, 'wp-config.php');

    if (!existsSync(wpConfigPath)) {
      return reply.code(404).send({ error: 'wp-config.php not found for this site' });
    }

    let configText = readFileSync(wpConfigPath, 'utf-8');
    const dbNameMatch = configText.match(/define\(\s*['"]DB_NAME['"]\s*,\s*['"]([^'"]+)['"]\s*\);/);
    const dbUserMatch = configText.match(/define\(\s*['"]DB_USER['"]\s*,\s*['"]([^'"]+)['"]\s*\);/);

    const dbName = dbNameMatch ? dbNameMatch[1] : ('wp_' + domain.replace(/[^a-z0-9]/g, '_').substring(0, 35));
    const dbUser = dbUserMatch ? dbUserMatch[1] : ('u_' + domain.replace(/[^a-z0-9]/g, '_').substring(0, 14));

    const { generatePassword } = await import('../utils/shell.js');
    const safePass = newPassword && newPassword.trim() ? newPassword.trim().replace(/['"\\]/g, '') : generatePassword(20, true);

    // 1. Create database & User in MariaDB with explicit privileges
    await shell(
      `mysql -u root -e "CREATE DATABASE IF NOT EXISTS \\\`${dbName}\\\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci; ` +
      `CREATE USER IF NOT EXISTS '${dbUser}'@'localhost' IDENTIFIED BY '${safePass}'; ` +
      `ALTER USER '${dbUser}'@'localhost' IDENTIFIED BY '${safePass}'; ` +
      `GRANT ALL PRIVILEGES ON \\\`${dbName}\\\`.* TO '${dbUser}'@'localhost'; ` +
      `FLUSH PRIVILEGES;" 2>/dev/null || mariadb -u root -e "CREATE DATABASE IF NOT EXISTS \\\`${dbName}\\\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci; CREATE USER IF NOT EXISTS '${dbUser}'@'localhost' IDENTIFIED BY '${safePass}'; ALTER USER '${dbUser}'@'localhost' IDENTIFIED BY '${safePass}'; GRANT ALL PRIVILEGES ON \\\`${dbName}\\\`.* TO '${dbUser}'@'localhost'; FLUSH PRIVILEGES;"`
    );

    // 2. Update wp-config.php with clean password and valid DB_NAME / DB_USER
    configText = configText
      .replace(/define\(\s*['"]DB_NAME['"]\s*,\s*['"].*?['"]\s*\);/g, `define( 'DB_NAME', '${dbName}' );`)
      .replace(/define\(\s*['"]DB_USER['"]\s*,\s*['"].*?['"]\s*\);/g, `define( 'DB_USER', '${dbUser}' );`)
      .replace(/define\(\s*['"]DB_PASSWORD['"]\s*,\s*['"].*?['"]\s*\);/g, `define( 'DB_PASSWORD', '${safePass}' );`);
    writeFileSync(wpConfigPath, configText);

    // 3. Check if WP core tables exist, if not run wp core install!
    let wpBin = config.bin.wp || '/usr/local/bin/wp';
    if (!existsSync(wpBin) && existsSync('/usr/bin/wp')) wpBin = '/usr/bin/wp';

    try {
      const checkTables = await shell(`mysql -u root -e "SHOW TABLES FROM \\\`${dbName}\\\`;"`);
      if (!checkTables.stdout || checkTables.stdout.trim() === '') {
        const sites = loadSites();
        const site = sites.find((s) => s.domain === domain);
        const adminUser = site?.adminUser || 'admin';
        const adminPass = site?.adminPassword || generatePassword(16, true);
        const adminEmail = site?.adminEmail || `admin@${domain}`;

        await run(wpBin, [
          'core', 'install',
          '--path=' + docRoot,
          `--url=http://${domain}`,
          `--title=${domain}`,
          `--admin_user=${adminUser}`,
          `--admin_email=${adminEmail}`,
          `--admin_password=${adminPass}`,
          '--skip-email',
          '--allow-root',
        ], { cwd: docRoot });
      }
    } catch {}

    // 4. Run repair & optimize on database
    await shell(`mysqlcheck -u root --auto-repair --optimize --databases "${dbName}" 2>&1`);

    return {
      success: true,
      message: `Database connection for '${domain}' successfully repaired and resynced!`,
      dbName,
      dbUser,
      newPassword: safePass,
    };
  });

  // ─── Static Asset & Browser Caching Status ─────────────
  app.get('/:domain/static-cache', async (request, reply) => {
    let { domain } = request.params;
    const sites = loadSites();
    const site = sites.find((s) => s.domain === domain || s.id === domain);
    if (site) domain = site.domain;

    const status = getSiteStaticCacheStatus(domain);
    return status;
  });

  // ─── Toggle / Update Static Asset Caching ───────────────
  app.post('/:domain/static-cache', async (request, reply) => {
    let { domain } = request.params;
    const sites = loadSites();
    const site = sites.find((s) => s.domain === domain || s.id === domain);
    if (site) domain = site.domain;

    const { enabled = true, stripQueryStrings = true } = request.body || {};
    const siteRoot = join(config.webRoot, domain);
    const docRoot = join(siteRoot, 'public_html');

    if (enabled) {
      injectStaticAssetHtaccess(docRoot);
      ensureVhConfExpires(domain);
    } else {
      removeStaticAssetHtaccess(docRoot);
    }

    ensureMuPluginCacheOptimizer(docRoot, !!stripQueryStrings);

    // If WordPress CLI available, update optm_qs
    const wpBin = config.bin.wp || '/usr/local/bin/wp';
    if (existsSync(join(docRoot, 'wp-load.php'))) {
      try {
        await run(wpBin, ['lscache-param', 'set', 'optm_qs', stripQueryStrings ? 'true' : 'false', `--path=${docRoot}`, '--allow-root'], { cwd: docRoot });
      } catch {}
    }

    return {
      success: true,
      message: `Static asset caching settings for '${domain}' updated successfully!`,
      status: getSiteStaticCacheStatus(domain),
    };
  });

  // ─── Run Full Static Asset Cache Optimization ───────────
  app.post('/:domain/optimize-static-cache', async (request, reply) => {
    let { domain } = request.params;
    const sites = loadSites();
    const site = sites.find((s) => s.domain === domain || s.id === domain);
    if (site) domain = site.domain;

    const { stripQueryStrings = true } = request.body || {};
    try {
      const results = await optimizeWordPressStaticCache(domain, stripQueryStrings);
      return {
        success: true,
        message: `Static asset caching & LiteSpeed optimization completed for '${domain}'!`,
        results,
      };
    } catch (err) {
      return reply.code(500).send({ error: 'Optimization failed', details: err.message });
    }
  });

  // ─── Verify Live Static Cache Headers (cURL Inspection) ──
  app.get('/:domain/check-static-cache', async (request, reply) => {
    let { domain } = request.params;
    const sites = loadSites();
    const site = sites.find((s) => s.domain === domain || s.id === domain);
    if (site) domain = site.domain;

    try {
      const check = await checkStaticAssetCaching(domain);
      return check;
    } catch (err) {
      return reply.code(500).send({ error: 'Cache verification check failed', details: err.message });
    }
  });
}


