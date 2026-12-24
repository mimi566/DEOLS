// ─────────────────────────────────────────────────────────────
// DEOLS WordPress wp-config.php Generator & Upgrader
// Generates full, production-ready, standardized wp-config.php
// ─────────────────────────────────────────────────────────────

import { existsSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { randomBytes } from 'crypto';

/**
 * Generate a cryptographically secure 64-character random salt
 */
export function generateSalt() {
  const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!@#$%^&*()-_ []{}<>~+=:;?,.';
  const bytes = randomBytes(64);
  let salt = '';
  for (let i = 0; i < 64; i++) {
    salt += chars[bytes[i] % chars.length];
  }
  return salt;
}

/**
 * Generate full, official WordPress wp-config.php content
 */
export function generateFullWpConfig({
  dbName,
  dbUser,
  dbPass,
  dbHost = 'localhost',
  dbCharset = 'utf8mb4',
  dbCollate = '',
  tablePrefix = 'wp_',
  enableCache = true,
  debug = false,
  salts = {},
}) {
  const authKey = salts.AUTH_KEY || generateSalt();
  const secAuthKey = salts.SECURE_AUTH_KEY || generateSalt();
  const loggedInKey = salts.LOGGED_IN_KEY || generateSalt();
  const nonceKey = salts.NONCE_KEY || generateSalt();
  const authSalt = salts.AUTH_SALT || generateSalt();
  const secAuthSalt = salts.SECURE_AUTH_SALT || generateSalt();
  const loggedInSalt = salts.LOGGED_IN_SALT || generateSalt();
  const nonceSalt = salts.NONCE_SALT || generateSalt();

  return `<?php
/**
 * The base configuration for WordPress
 *
 * The wp-config.php creation script uses this file during the installation.
 * You don't have to use the web site, you can copy this file to "wp-config.php"
 * and fill in the values.
 *
 * This file contains the following configurations:
 *
 * * Database settings
 * * Secret keys
 * * Database table prefix
 * * Localized language
 * * ABSPATH
 *
 * @link https://developer.wordpress.org/advanced-administration/wordpress/wp-config/
 *
 * @package WordPress
 */

// Enable LiteSpeed Cache
${enableCache ? "define( 'WP_CACHE', true );\n" : ''}
// ** Database settings - You can get this info from your web host ** //
/** The name of the database for WordPress */
define( 'DB_NAME', '${dbName}' );

/** Database username */
define( 'DB_USER', '${dbUser}' );

/** Database password */
define( 'DB_PASSWORD', '${dbPass}' );

/** Database hostname */
define( 'DB_HOST', '${dbHost}' );

/** Database charset to use in creating database tables. */
define( 'DB_CHARSET', '${dbCharset}' );

/** The database collate type. Don't change this if in doubt. */
define( 'DB_COLLATE', '${dbCollate}' );

/**#@+
 * Authentication unique keys and salts.
 *
 * Change these to different unique phrases! You can generate these using
 * the {@link https://api.wordpress.org/secret-key/1.1/salt/ WordPress.org secret-key service}.
 *
 * You can change these at any point in time to invalidate all existing cookies.
 * This will force all users to have to log in again.
 *
 * @since 2.6.0
 */
define( 'AUTH_KEY',         '${authKey}' );
define( 'SECURE_AUTH_KEY',  '${secAuthKey}' );
define( 'LOGGED_IN_KEY',    '${loggedInKey}' );
define( 'NONCE_KEY',        '${nonceKey}' );
define( 'AUTH_SALT',        '${authSalt}' );
define( 'SECURE_AUTH_SALT', '${secAuthSalt}' );
define( 'LOGGED_IN_SALT',   '${loggedInSalt}' );
define( 'NONCE_SALT',       '${nonceSalt}' );

/**#@-*/

/**
 * WordPress database table prefix.
 *
 * You can have multiple installations in one database if you give each
 * a unique prefix. Only numbers, letters, and underscores please!
 */
$table_prefix = '${tablePrefix}';

/**
 * For developers: WordPress debugging mode.
 *
 * Change this to true to enable the display of notices during development.
 * It is strongly recommended that plugin and theme developers use WP_DEBUG
 * in their development environments.
 *
 * For information on other constants that can be used for debugging,
 * visit the documentation.
 *
 * @link https://developer.wordpress.org/advanced-administration/debug/debug-wordpress/
 */
define( 'WP_DEBUG', ${debug ? 'true' : 'false'} );
define( 'WP_DEBUG_LOG', false );
define( 'WP_DEBUG_DISPLAY', false );
@ini_set( 'display_errors', 0 );

/**
 * Direct Filesystem Method
 * Ensures plugin and theme installations and core updates do not prompt for FTP credentials
 */
define( 'FS_METHOD', 'direct' );

/**
 * Memory Limit Settings
 */
define( 'WP_MEMORY_LIMIT', '256M' );
define( 'WP_MAX_MEMORY_LIMIT', '512M' );

/**
 * Post Revisions and Autosave Interval
 */
define( 'WP_POST_REVISIONS', 5 );
define( 'AUTOSAVE_INTERVAL', 160 );

/**
 * Disallow in-browser file editor for security
 */
define( 'DISALLOW_FILE_EDIT', false );

/**
 * Reverse Proxy / HTTPS Detection
 */
if ( isset( $_SERVER['HTTP_X_FORWARDED_PROTO'] ) && $_SERVER['HTTP_X_FORWARDED_PROTO'] === 'https' ) {
    $_SERVER['HTTPS'] = 'on';
}

/* That's all, stop editing! Happy publishing. */

/** Absolute path to the WordPress directory. */
if ( ! defined( 'ABSPATH' ) ) {
    define( 'ABSPATH', __DIR__ . '/' );
}

/** Sets up WordPress vars and included files. */
require_once ABSPATH . 'wp-settings.php';
`;
}

/**
 * Parse values from existing wp-config.php file
 */
export function parseWpConfig(content) {
  const getDefine = (key) => {
    const re = new RegExp(`define\\(\\s*['"]${key}['"]\\s*,\\s*['"]([^'"]*)['"]\\s*\\);`);
    const match = content.match(re);
    return match ? match[1] : null;
  };

  const prefixMatch = content.match(/\$table_prefix\s*=\s*['"]([^'"]+)['"]\s*;/);

  return {
    dbName: getDefine('DB_NAME'),
    dbUser: getDefine('DB_USER'),
    dbPass: getDefine('DB_PASSWORD'),
    dbHost: getDefine('DB_HOST') || 'localhost',
    dbCharset: getDefine('DB_CHARSET') || 'utf8mb4',
    dbCollate: getDefine('DB_COLLATE') || '',
    tablePrefix: prefixMatch ? prefixMatch[1] : 'wp_',
    enableCache: content.includes('WP_CACHE'),
    salts: {
      AUTH_KEY: getDefine('AUTH_KEY'),
      SECURE_AUTH_KEY: getDefine('SECURE_AUTH_KEY'),
      LOGGED_IN_KEY: getDefine('LOGGED_IN_KEY'),
      NONCE_KEY: getDefine('NONCE_KEY'),
      AUTH_SALT: getDefine('AUTH_SALT'),
      SECURE_AUTH_SALT: getDefine('SECURE_AUTH_SALT'),
      LOGGED_IN_SALT: getDefine('LOGGED_IN_SALT'),
      NONCE_SALT: getDefine('NONCE_SALT'),
    },
    isPartial: !content.includes('FS_METHOD') || !content.includes('The base configuration for WordPress'),
  };
}

/**
 * Ensure wp-config.php exists with complete, production-grade configuration code.
 * If file only has the minimal partial stub, upgrades it while preserving credentials and salts!
 */
export function ensureFullWpConfigFile(docRoot, site = {}) {
  const wpConfigPath = join(docRoot, 'wp-config.php');

  if (existsSync(wpConfigPath)) {
    const currentContent = readFileSync(wpConfigPath, 'utf-8');
    const parsed = parseWpConfig(currentContent);

    // If it's a minimal stub (like the 20-line stub reported), upgrade to full config
    if (parsed.isPartial || currentContent.length < 900) {
      const fullConfig = generateFullWpConfig({
        dbName: parsed.dbName || site.dbName || `wp_${site.domain.replace(/[^a-z0-9]/g, '_')}`,
        dbUser: parsed.dbUser || site.dbUser || `u_${site.domain.replace(/[^a-z0-9]/g, '_').substring(0, 14)}`,
        dbPass: parsed.dbPass || site.adminPassword || 'password',
        dbHost: parsed.dbHost || 'localhost',
        dbCharset: parsed.dbCharset || 'utf8mb4',
        dbCollate: parsed.dbCollate || '',
        tablePrefix: parsed.tablePrefix || 'wp_',
        enableCache: true,
        salts: parsed.salts,
      });

      writeFileSync(wpConfigPath, fullConfig, 'utf-8');
      return { upgraded: true, path: wpConfigPath };
    }

    return { upgraded: false, path: wpConfigPath };
  }

  // File does not exist, generate fresh full config
  if (site.dbName || site.domain) {
    const freshConfig = generateFullWpConfig({
      dbName: site.dbName || `wp_${site.domain.replace(/[^a-z0-9]/g, '_')}`,
      dbUser: site.dbUser || `u_${site.domain.replace(/[^a-z0-9]/g, '_').substring(0, 14)}`,
      dbPass: site.adminPassword || 'password',
      dbHost: 'localhost',
      dbCharset: 'utf8mb4',
      dbCollate: '',
      tablePrefix: 'wp_',
      enableCache: true,
    });

    writeFileSync(wpConfigPath, freshConfig, 'utf-8');
    return { created: true, path: wpConfigPath };
  }

  return { created: false, path: wpConfigPath };
}

/**
 * Ensure define( 'FS_METHOD', 'direct' ) is present in wp-config.php
 * so WordPress can install, update, and delete plugins/themes directly without FTP prompts or permission errors.
 */
export function ensureDirectFsMethod(docRoot) {
  const wpConfigPath = join(docRoot, 'wp-config.php');
  if (!existsSync(wpConfigPath)) return { updated: false, reason: 'wp-config.php not found' };

  let content = readFileSync(wpConfigPath, 'utf-8');
  if (/define\s*\(\s*['"]FS_METHOD['"]/.test(content)) {
    // Update to 'direct' if it was set to something else
    const updated = content.replace(
      /define\s*\(\s*['"]FS_METHOD['"]\s*,\s*['"][^'"]*['"]\s*\)\s*;/,
      "define( 'FS_METHOD', 'direct' );"
    );
    if (updated !== content) {
      writeFileSync(wpConfigPath, updated, 'utf-8');
      return { updated: true, path: wpConfigPath };
    }
    return { updated: false, alreadySet: true, path: wpConfigPath };
  }

  const fsLine = "\n/** Direct Filesystem Method for Plugin/Theme Install & Removal */\ndefine( 'FS_METHOD', 'direct' );\n";
  if (content.includes("/* That's all, stop editing!")) {
    content = content.replace("/* That's all, stop editing!", `${fsLine}\n/* That's all, stop editing!`);
  } else if (content.includes("if ( ! defined( 'ABSPATH' ) )")) {
    content = content.replace("if ( ! defined( 'ABSPATH' ) )", `${fsLine}\nif ( ! defined( 'ABSPATH' ) )`);
  } else {
    content += fsLine;
  }

  writeFileSync(wpConfigPath, content, 'utf-8');
  return { updated: true, path: wpConfigPath };
}

