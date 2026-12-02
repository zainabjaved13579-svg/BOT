const http = require('node:http');
const { randomBytes } = require('node:crypto');
const { ChannelType, PermissionFlagsBits } = require('discord.js');
const { createThemeKey } = require('./utils');

const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const HANDOFF_TTL_MS = 2 * 60 * 1000;
const GUILD_CACHE_TTL_MS = 30 * 1000;
const MAX_BODY_BYTES = 64 * 1024;
const MANAGE_GUILD = 1n << 5n;
const ADMINISTRATOR = 1n << 3n;

function hasManageGuildPermission(permissionBits) {
  try {
    const permissions = BigInt(permissionBits || '0');
    return (permissions & (MANAGE_GUILD | ADMINISTRATOR)) !== 0n;
  } catch {
    return false;
  }
}

function createDashboardServer({ client, pool, getGuildSettings, updateGuildSettings, postTicketPanel, env = process.env }) {
  const requiredConfig = [
    env.DISCORD_CLIENT_SECRET,
    env.DASHBOARD_CALLBACK_URL,
    env.DASHBOARD_URL
  ];
  if (requiredConfig.every(value => !value)) return null;
  if (requiredConfig.some(value => !value) || !(env.DASHBOARD_CLIENT_ID || env.CLIENT_ID)) {
    throw new Error('Dashboard OAuth needs DISCORD_CLIENT_SECRET, DASHBOARD_CALLBACK_URL, DASHBOARD_URL, and CLIENT_ID.');
  }

  const clientId = env.DASHBOARD_CLIENT_ID || env.CLIENT_ID;
  const clientSecret = env.DISCORD_CLIENT_SECRET;
  const callbackUrl = new URL(env.DASHBOARD_CALLBACK_URL);
  const dashboardUrl = new URL(env.DASHBOARD_URL);
  const dashboardOrigin = dashboardUrl.origin;
  const isLocalUrl = url => ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((!['https:', 'http:'].includes(callbackUrl.protocol) ||
       (callbackUrl.protocol !== 'https:' && !isLocalUrl(callbackUrl))) ||
      (dashboardUrl.protocol !== 'https:' && !isLocalUrl(dashboardUrl))) {
    throw new Error('Dashboard callback and website URLs must use HTTPS, except for localhost development.');
  }

  const sessions = new Map();
  const oauthStates = new Map();
  const handoffs = new Map();

  function writeJson(response, status, value) {
    response.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    });
    response.end(JSON.stringify(value));
  }

  function setCorsHeaders(request, response) {
    const origin = request.headers.origin;
    if (origin && origin !== dashboardOrigin) return false;
    if (origin) {
      response.setHeader('Access-Control-Allow-Origin', dashboardOrigin);
      response.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS');
      response.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
      response.setHeader('Vary', 'Origin');
    }
    return true;
  }

  function redirectToDashboard(response, hashValue) {
    const destination = new URL(dashboardUrl);
    destination.hash = hashValue;
    response.writeHead(302, {
      Location: destination.toString(),
      'Cache-Control': 'no-store'
    });
    response.end();
  }

  function requestError(statusCode, message) {
    const error = new Error(message);
    error.statusCode = statusCode;
    return error;
  }

  async function readJsonBody(request) {
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) throw requestError(413, 'Request body is too large.');
      chunks.push(chunk);
    }
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new Error('Expected a JSON object.');
      }
      return body;
    } catch {
      throw requestError(400, 'Request body must be a valid JSON object.');
    }
  }

  function cookieValue(request, name) {
    const cookieHeader = request.headers.cookie || '';
    const match = cookieHeader.split(';').map(value => value.trim())
      .find(value => value.startsWith(`${name}=`));
    return match ? decodeURIComponent(match.slice(name.length + 1)) : '';
  }

  async function discordRequest(path, accessToken) {
    const response = await fetch(`https://discord.com/api/v10${path}`, {
      headers: { Authorization: `Bearer ${accessToken}` }
    });
    if (!response.ok) throw requestError(502, 'Discord could not verify this dashboard request.');
    return response.json();
  }

  async function exchangeOAuthCode(code) {
    const response = await fetch('https://discord.com/api/v10/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: 'authorization_code',
        code,
        redirect_uri: callbackUrl.toString()
      })
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok || !result.access_token) {
      throw requestError(401, 'Discord login could not be completed. Please try again.');
    }
    return result;
  }

  function getSession(request) {
    const authorization = request.headers.authorization || '';
    if (!authorization.startsWith('Bearer ')) {
      throw requestError(401, 'Log in with Discord to continue.');
    }
    const token = authorization.slice(7);
    const session = sessions.get(token);
    if (!session || session.expiresAt <= Date.now()) {
      sessions.delete(token);
      throw requestError(401, 'Your dashboard session expired. Please log in again.');
    }
    return { token, session };
  }

  async function getUserGuilds(session) {
    if (session.guilds && Date.now() - session.guildsFetchedAt < GUILD_CACHE_TTL_MS) {
      return session.guilds;
    }
    const guilds = await discordRequest('/users/@me/guilds', session.accessToken);
    session.guilds = guilds;
    session.guildsFetchedAt = Date.now();
    return guilds;
  }

  async function authorizeGuild(session, guildId) {
    const userGuild = (await getUserGuilds(session))
      .find(guild => guild.id === guildId && hasManageGuildPermission(guild.permissions));
    if (!userGuild) throw requestError(403, 'You need Manage Server permission for this server.');
    const guild = client.guilds.cache.get(guildId);
    if (!guild) throw requestError(404, 'Hawk Bot is not currently in this server.');
    return guild;
  }

  function isTextChannel(channel) {
    return channel && [ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(channel.type);
  }

  function requireChannel(guild, channelId, label, predicate = isTextChannel) {
    if (channelId === null) return null;
    if (typeof channelId !== 'string' || !predicate(guild.channels.cache.get(channelId))) {
      throw requestError(400, `Choose a valid ${label} from this server.`);
    }
    return guild.channels.cache.get(channelId);
  }

  function requireRole(guild, roleId, label) {
    if (roleId === null) return null;
    const role = typeof roleId === 'string' ? guild.roles.cache.get(roleId) : null;
    if (!role || role.id === guild.id || role.managed) {
      throw requestError(400, `Choose a valid ${label} from this server.`);
    }
    return role;
  }

  function normalizeThemes(input) {
    if (!Array.isArray(input) || input.length > 20) {
      throw requestError(400, 'Provide at most 20 ticket themes.');
    }
    const keys = new Set();
    return input.map((theme, index) => {
      const label = typeof theme?.name === 'string' ? theme.name.trim() : '';
      const description = typeof theme?.description === 'string' ? theme.description.trim() : '';
      const emoji = typeof theme?.emoji === 'string' ? theme.emoji.trim() : '';
      const questions = theme?.questions === undefined ? [] : theme.questions;
      if (!label || label.length > 80 || !description || description.length > 100 ||
          !emoji || emoji.length > 100 || !Array.isArray(questions) || questions.length > 20 ||
          questions.some(question => typeof question !== 'string' || !question.trim() || question.length > 200)) {
        throw requestError(400, `Ticket theme ${index + 1} has invalid name, description, emoji, or questions.`);
      }
      const themeKey = createThemeKey(label);
      if (keys.has(themeKey)) throw requestError(400, `Ticket theme name "${label}" is duplicated.`);
      keys.add(themeKey);
      return {
        themeKey,
        label,
        description,
        emoji,
        questions: questions.map(question => question.trim())
      };
    });
  }

  async function getTicketDashboardData(guild) {
    const settings = await getGuildSettings(guild.id);
    const { rows: themes } = await pool.query(
      'SELECT theme_key, label, description, emoji, questions FROM ticket_themes WHERE guild_id = $1 ORDER BY label',
      [guild.id]
    );
    const textChannels = guild.channels.cache
      .filter(channel => isTextChannel(channel))
      .map(channel => ({ id: channel.id, name: channel.name }));
    const categories = guild.channels.cache
      .filter(channel => channel.type === ChannelType.GuildCategory)
      .map(channel => ({ id: channel.id, name: channel.name }));
    const roles = guild.roles.cache
      .filter(role => role.id !== guild.id && !role.managed)
      .map(role => ({ id: role.id, name: role.name }));
    return {
      settings: {
        categoryId: settings.ticket_category_id || null,
        staffRoleId: settings.ticket_staff_role_id || null,
        transcriptChannelId: settings.transcript_channel_id || null,
        reviewChannelId: settings.application_review_channel_id || null,
        applicationRoleId: settings.application_staff_role_id || null,
        applicationPanelChannelId: settings.application_channel_id || null,
        applicationQuestions: Array.isArray(settings.application_questions) ? settings.application_questions : [],
        panelChannelId: settings.ticket_panel_channel_id || null
      },
      themes: themes.map(theme => ({
        name: theme.label,
        description: theme.description,
        emoji: theme.emoji || '🎫',
        questions: Array.isArray(theme.questions) ? theme.questions : []
      })),
      options: { textChannels, categories, roles }
    };
  }

  async function saveTicketDashboardData(guild, body) {
    const settings = {};
    const mapping = {
      categoryId: 'ticket_category_id',
      staffRoleId: 'ticket_staff_role_id',
      transcriptChannelId: 'transcript_channel_id',
      reviewChannelId: 'application_review_channel_id',
      applicationRoleId: 'application_staff_role_id',
      applicationPanelChannelId: 'application_channel_id',
      panelChannelId: 'ticket_panel_channel_id'
    };
    for (const [field, column] of Object.entries(mapping)) {
      if (!Object.hasOwn(body, field)) continue;
      if (field === 'categoryId') {
        requireChannel(guild, body[field], 'ticket category', channel => channel?.type === ChannelType.GuildCategory);
      } else if (['staffRoleId', 'applicationRoleId'].includes(field)) {
        const role = requireRole(guild, body[field], 'role');
        if (field === 'applicationRoleId' && role) {
          const botMember = guild.members.me || await guild.members.fetchMe();
          if (!botMember.permissions.has(PermissionFlagsBits.ManageRoles) ||
              role.position >= botMember.roles.highest.position) {
            throw requestError(400, 'The bot needs Manage Roles and the application role must be below its highest role.');
          }
        }
      } else {
        requireChannel(guild, body[field], 'text channel');
      }
      settings[column] = body[field];
    }
    if (Object.hasOwn(body, 'applicationQuestions')) {
      const questions = body.applicationQuestions;
      if (!Array.isArray(questions) || questions.length > 20 ||
          questions.some(question => typeof question !== 'string' || !question.trim() || question.length > 200)) {
        throw requestError(400, 'Provide up to 20 non-empty application questions, each no longer than 200 characters.');
      }
      settings.application_questions = JSON.stringify(questions.map(question => question.trim()));
    }
    if (Object.hasOwn(body, 'themes')) {
      const themes = normalizeThemes(body.themes);
      for (const theme of themes) {
        await pool.query(
          `INSERT INTO ticket_themes (guild_id, theme_key, label, description, emoji, questions)
          VALUES ($1, $2, $3, $4, $5, $6)
          ON CONFLICT (guild_id, theme_key) DO UPDATE
          SET label = EXCLUDED.label, description = EXCLUDED.description, emoji = EXCLUDED.emoji,
            questions = EXCLUDED.questions`,
          [guild.id, theme.themeKey, theme.label, theme.description, theme.emoji, JSON.stringify(theme.questions)]
        );
      }
      const keys = themes.map(theme => theme.themeKey);
      if (keys.length) {
        await pool.query(
          `DELETE FROM ticket_themes WHERE guild_id = $1 AND theme_key NOT IN (${keys.map((_, index) => `$${index + 2}`).join(', ')})`,
          [guild.id, ...keys]
        );
      } else {
        await pool.query('DELETE FROM ticket_themes WHERE guild_id = $1', [guild.id]);
      }
    }
    await updateGuildSettings(guild.id, settings);
    return getTicketDashboardData(guild);
  }

  async function handleRequest(request, response) {
    if (!setCorsHeaders(request, response)) {
      writeJson(response, 403, { error: 'This website is not allowed to use the Hawk Bot dashboard API.' });
      return;
    }
    if (request.method === 'OPTIONS') {
      response.writeHead(204);
      response.end();
      return;
    }

    const url = new URL(request.url, 'http://localhost');
    if (request.method === 'GET' && url.pathname === '/auth/discord') {
      const state = randomBytes(24).toString('hex');
      oauthStates.set(state, Date.now() + 10 * 60 * 1000);
      const secure = callbackUrl.protocol === 'https:' ? '; Secure' : '';
      response.setHeader('Set-Cookie', `hawk_oauth_state=${state}; HttpOnly; SameSite=Lax; Path=/auth/discord/callback; Max-Age=600${secure}`);
      const authorizationUrl = new URL('https://discord.com/oauth2/authorize');
      authorizationUrl.search = new URLSearchParams({
        client_id: clientId,
        redirect_uri: callbackUrl.toString(),
        response_type: 'code',
        scope: 'identify guilds',
        state
      }).toString();
      response.writeHead(302, { Location: authorizationUrl.toString(), 'Cache-Control': 'no-store' });
      response.end();
      return;
    }

    if (request.method === 'GET' && url.pathname === '/auth/discord/callback') {
      const state = url.searchParams.get('state');
      const stateExpiry = state && oauthStates.get(state);
      oauthStates.delete(state);
      if (!stateExpiry || stateExpiry <= Date.now() || cookieValue(request, 'hawk_oauth_state') !== state) {
        throw requestError(400, 'Discord login could not be verified. Please start login again.');
      }
      const secure = callbackUrl.protocol === 'https:' ? '; Secure' : '';
      response.setHeader('Set-Cookie', `hawk_oauth_state=; HttpOnly; SameSite=Lax; Path=/auth/discord/callback; Max-Age=0${secure}`);
      const code = url.searchParams.get('code');
      if (!code) throw requestError(400, 'Discord did not return a login code.');
      const tokenData = await exchangeOAuthCode(code);
      const [profile, guilds] = await Promise.all([
        discordRequest('/users/@me', tokenData.access_token),
        discordRequest('/users/@me/guilds', tokenData.access_token)
      ]);
      const handoff = randomBytes(32).toString('hex');
      handoffs.set(handoff, {
        profile,
        accessToken: tokenData.access_token,
        guilds,
        guildsFetchedAt: Date.now(),
        handoffExpiresAt: Date.now() + HANDOFF_TTL_MS,
        expiresAt: Math.min(Date.now() + SESSION_TTL_MS, Date.now() + Number(tokenData.expires_in || 3600) * 1000)
      });
      redirectToDashboard(response, `hawk_auth=${handoff}`);
      return;
    }

    if (request.method === 'POST' && url.pathname === '/api/auth/exchange') {
      const body = await readJsonBody(request);
      const pending = handoffs.get(body.code);
      handoffs.delete(body.code);
      if (!pending || pending.handoffExpiresAt <= Date.now()) {
        throw requestError(401, 'This login link expired. Please log in with Discord again.');
      }
      const sessionToken = randomBytes(32).toString('hex');
      sessions.set(sessionToken, pending);
      const { profile } = pending;
      writeJson(response, 200, {
        sessionToken,
        expiresAt: pending.expiresAt,
        user: {
          id: profile.id,
          username: profile.global_name || profile.username,
          avatar: profile.avatar
            ? `https://cdn.discordapp.com/avatars/${profile.id}/${profile.avatar}.${profile.avatar.startsWith('a_') ? 'gif' : 'png'}`
            : null
        }
      });
      return;
    }

    if (url.pathname.startsWith('/api/')) {
      const { token, session } = getSession(request);
      if (request.method === 'POST' && url.pathname === '/api/auth/logout') {
        sessions.delete(token);
        writeJson(response, 200, { ok: true });
        return;
      }
      if (request.method === 'GET' && url.pathname === '/api/auth/me') {
        const profile = session.profile;
        writeJson(response, 200, {
          user: {
            id: profile.id,
            username: profile.global_name || profile.username,
            avatar: profile.avatar
              ? `https://cdn.discordapp.com/avatars/${profile.id}/${profile.avatar}.${profile.avatar.startsWith('a_') ? 'gif' : 'png'}`
              : null
          }
        });
        return;
      }
      if (request.method === 'GET' && url.pathname === '/api/guilds') {
        const guilds = await getUserGuilds(session);
        const manageable = guilds.filter(guild =>
          hasManageGuildPermission(guild.permissions) && client.guilds.cache.has(guild.id)
        );
        writeJson(response, 200, {
          guilds: manageable.map(guild => ({
            id: guild.id,
            name: guild.name,
            icon: guild.icon
              ? `https://cdn.discordapp.com/icons/${guild.id}/${guild.icon}.png`
              : null
          }))
        });
        return;
      }

      const guildRoute = url.pathname.match(/^\/api\/guilds\/(\d+)\/tickets(?:\/panel)?$/);
      if (guildRoute) {
        const guild = await authorizeGuild(session, guildRoute[1]);
        if (request.method === 'GET' && url.pathname.endsWith('/tickets')) {
          writeJson(response, 200, await getTicketDashboardData(guild));
          return;
        }
        if (request.method === 'PUT' && url.pathname.endsWith('/tickets')) {
          const body = await readJsonBody(request);
          writeJson(response, 200, await saveTicketDashboardData(guild, body));
          return;
        }
        if (request.method === 'POST' && url.pathname.endsWith('/tickets/panel')) {
          const body = await readJsonBody(request);
          const settings = await getGuildSettings(guild.id);
          const channelId = body.channelId || settings.ticket_panel_channel_id;
          const channel = requireChannel(guild, channelId, 'panel channel');
          await updateGuildSettings(guild.id, { ticket_panel_channel_id: channel.id });
          await postTicketPanel(channel, guild.id);
          writeJson(response, 200, { ok: true, channel: { id: channel.id, name: channel.name } });
          return;
        }
      }
    }

    writeJson(response, 404, { error: 'Dashboard API route not found.' });
  }

  const server = http.createServer((request, response) => {
    handleRequest(request, response).catch(error => {
      const status = Number.isInteger(error.statusCode) ? error.statusCode : 500;
      if (status >= 500) console.error('Dashboard API request failed:', error);
      if (!response.headersSent) writeJson(response, status, {
        error: status === 500 ? 'The dashboard request failed. Please try again.' : error.message
      });
      else response.end();
    });
  });

  return {
    start() {
      const port = Number(env.DASHBOARD_PORT || env.PORT || 3001);
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '0.0.0.0', () => {
          server.removeListener('error', reject);
          console.log(`Hawk Bot dashboard API listening on port ${port}.`);
          resolve();
        });
      });
    },
    close() {
      return new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
      });
    }
  };
}

module.exports = { createDashboardServer, hasManageGuildPermission };
