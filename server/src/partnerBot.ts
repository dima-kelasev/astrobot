import { escapeHtml } from './botcore.js';
import { env, maxAdminIds, maxBotName, tgBotName } from './env.js';
import { MaxClient, runMaxPolling, type MaxButton, type MaxUpdate } from './max.js';
import {
  INVITE_PREFIX,
  LINK_PREFIX,
  MAX_LINKS,
  attachReceipt,
  createInvite,
  createLink,
  getPayout,
  inviteState,
  listLinks,
  listPayouts,
  listRefPartners,
  partnerById,
  partnerByMax,
  partnerStats,
  payoutAmountKop,
  pendingPayouts,
  registerPartner,
  requestPayout,
  setPartnerActive,
  settlePayout,
  validInn,
  type Payout,
  type RefPartner
} from './referral.js';

// Отдельный бот MAX для партнёров: регистрация по приглашению, ссылки, статистика и заявки на выплату.

const isAdmin = (maxUserId: number) => maxAdminIds.includes(maxUserId);

const money = (kop: number) => `${new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 }).format(kop / 100)} ₽`;

const date = (iso: string) => new Date(iso).toLocaleDateString('ru-RU', { timeZone: 'Europe/Moscow' });

const partnerBotName = () => env.PARTNER_BOT_USERNAME.replace(/^@/, '');

type State = { kind: 'inn'; invite: string; name: string } | { kind: 'link' } | { kind: 'payout' };

const states = new Map<number, State>();

const linkUrls = (code: string) => {
  const urls: string[] = [];
  if (maxBotName) urls.push(`MAX: https://max.ru/${maxBotName}?start=${LINK_PREFIX}${code}`);
  if (tgBotName) urls.push(`Telegram: https://t.me/${tgBotName}?start=${LINK_PREFIX}${code}`);
  return urls;
};

const termsText = () =>
  [
    '<b>Условия партнёрской программы Фреи</b>',
    '',
    `• Вы получаете ${env.PARTNER_SHARE}% от всех оплат приведённых вами пользователей без ограничения по сроку. Процент считается от суммы, которая приходит нам после комиссии ЮKassa.`,
    '• Пользователь закрепляется за вами, если он впервые открыл Фрею по вашей ссылке.',
    `• Деньги становятся доступны к выводу через ${env.PARTNER_HOLD_DAYS} дн. после оплаты.`,
    `• Вывод от ${money(env.PARTNER_MIN_PAYOUT * 100)} по заявке, переводом по СБП.`,
    '• Партнёр должен быть самозанятым и после каждой выплаты присылать чек из «Мой налог».',
    '• Запрещены спам, обман пользователей и реклама от имени Фреи без согласования. За нарушения доступ отключается.'
  ].join('\n');

const cabinetButtons = (linkCount: number): MaxButton[][] => [
  [
    { type: 'callback', text: `Мои ссылки · ${linkCount}`, payload: 'links' },
    { type: 'callback', text: 'Новая ссылка', payload: 'link_new' }
  ],
  [
    { type: 'callback', text: 'Вывести', payload: 'payout' },
    { type: 'callback', text: 'Выплаты', payload: 'payouts' }
  ],
  [
    { type: 'callback', text: 'Условия', payload: 'terms' },
    { type: 'callback', text: 'Обновить', payload: 'cabinet' }
  ]
];

const statsLines = (partnerId: number) => {
  const s = partnerStats(partnerId);
  return {
    stats: s,
    lines: [
      `Пришло пользователей: <b>${s.users}</b>`,
      `Купили: <b>${s.buyers}</b> · оплат: <b>${s.payments}</b>`,
      `Сумма оплат: <b>${money(s.grossKop)}</b>`,
      `После комиссии ЮKassa: ${money(s.incomeKop)}`,
      `Ваши ${env.PARTNER_SHARE}%: <b>${money(s.earnedKop)}</b>`,
      '',
      `Баланс: <b>${money(s.balanceKop)}</b>`,
      `Доступно к выводу: <b>${money(s.availableKop)}</b>`,
      `Выведено: ${money(s.paidKop)}${s.pendingKop ? ` · в заявке: ${money(s.pendingKop)}` : ''}`
    ]
  };
};

const sendCabinet = async (client: MaxClient, partner: RefPartner) => {
  const { lines } = statsLines(partner.id);
  const text = [
    `<b>Кабинет партнёра</b> · ${escapeHtml(partner.name)}`,
    '',
    ...lines,
    '',
    `<i>Оплата становится доступна к выводу через ${env.PARTNER_HOLD_DAYS} дн. Вывод от ${money(env.PARTNER_MIN_PAYOUT * 100)}.</i>`
  ].join('\n');
  await client.send(partner.maxUserId, text, cabinetButtons(listLinks(partner.id).length));
};

const linksText = (partnerId: number) => {
  const { links } = partnerStats(partnerId);
  if (!links.length) return 'Ссылок пока нет. Создайте первую кнопкой «Новая ссылка».';
  const blocks = links.map((item) =>
    [
      `<b>${escapeHtml(item.link.title)}</b>`,
      ...linkUrls(item.link.code),
      `Переходы: ${item.clicks} · новые: ${item.users} · купили: ${item.buyers}`,
      `Оплаты: ${item.payments} на ${money(item.grossKop)} · ваши: ${money(item.shareKop)}`
    ].join('\n')
  );
  return ['<b>Ваши ссылки</b>', ...blocks].join('\n\n');
};

const statusLabel: Record<Payout['status'], string> = { pending: 'ждёт перевода', paid: 'выплачено', rejected: 'отклонено' };

const payoutLine = (p: Payout) =>
  `№${p.id} · ${date(p.createdAt)} · ${money(p.amountKop)} · ${statusLabel[p.status]}${p.status === 'paid' ? (p.receipt ? ' · чек есть' : ' · ждём чек') : ''}`;

const payoutsText = (partnerId: number) => {
  const list = listPayouts(partnerId);
  if (!list.length) return 'Заявок на выплату ещё не было.';
  return ['<b>Выплаты</b>', ...list.map(payoutLine)].join('\n');
};

const notifyAdmins = async (client: MaxClient, text: string, buttons: MaxButton[][] = []) => {
  for (const id of maxAdminIds) {
    try {
      await client.send(id, text, buttons);
    } catch (error) {
      console.error('Партнёрский бот: не удалось уведомить админа', id, error instanceof Error ? error.message : error);
    }
  }
};

const payoutButtons = (id: number): MaxButton[][] => [
  [
    { type: 'callback', text: 'Выплачено', payload: `po_paid:${id}` },
    { type: 'callback', text: 'Отклонить', payload: `po_rej:${id}` }
  ]
];

const adminPayoutText = (p: Payout) => {
  const partner = partnerById(p.partnerId);
  return [
    `<b>Заявка на выплату №${p.id}</b>`,
    `Партнёр: ${escapeHtml(partner?.name ?? '?')} (ID ${p.partnerId}), ИНН ${partner?.inn ?? '?'}`,
    `Сумма: <b>${money(p.amountKop)}</b>`,
    `Реквизиты: ${escapeHtml(p.details)}`,
    `Создана: ${date(p.createdAt)}`
  ].join('\n');
};

// ——— Админ ———

const adminPartnerText = (partner: RefPartner) => {
  const { lines } = statsLines(partner.id);
  return [
    `<b>${escapeHtml(partner.name)}</b> · ID ${partner.id}${partner.active ? '' : ' · <b>отключён</b>'}`,
    `MAX ID: ${partner.maxUserId} · ИНН ${partner.inn} · с ${date(partner.createdAt)}`,
    '',
    ...lines,
    '',
    linksText(partner.id),
    '',
    payoutsText(partner.id)
  ].join('\n');
};

const sendPartnersList = async (client: MaxClient, adminId: number) => {
  const partners = listRefPartners();
  if (!partners.length) {
    await client.send(adminId, 'Партнёров пока нет. Пригласите: /invite заметка');
    return;
  }
  let users = 0;
  let gross = 0;
  let earned = 0;
  let paid = 0;
  const rows = partners.map((p) => {
    const s = partnerStats(p.id);
    users += s.users;
    gross += s.grossKop;
    earned += s.earnedKop;
    paid += s.paidKop;
    return `${p.active ? '' : '⛔ '}<b>${escapeHtml(p.name)}</b> · ${s.users} польз. · ${s.buyers} купили · ${money(s.grossKop)} · партнёру ${money(s.earnedKop)} · к выводу ${money(s.availableKop)}`;
  });
  const text = [
    '<b>Партнёры</b>',
    ...rows,
    '',
    `Итого: ${users} польз. · оплат на ${money(gross)} · начислено ${money(earned)} · выплачено ${money(paid)}`
  ].join('\n');
  const buttons: MaxButton[][] = partners.map((p) => [{ type: 'callback', text: p.name.slice(0, 40), payload: `adm_p:${p.id}` }]);
  await client.send(adminId, text, buttons);
};

const handleAdminCommand = async (client: MaxClient, adminId: number, command: string, args: string) => {
  if (command === '/invite') {
    const code = createInvite(args);
    const name = partnerBotName();
    const url = name ? `https://max.ru/${name}?start=${INVITE_PREFIX}${code}` : `${INVITE_PREFIX}${code}`;
    await client.send(adminId, [`Одноразовое приглашение${args ? ` (${escapeHtml(args)})` : ''}:`, url].join('\n'));
    return true;
  }
  if (command === '/partners') {
    await sendPartnersList(client, adminId);
    return true;
  }
  if (command === '/payouts') {
    const list = pendingPayouts();
    if (!list.length) await client.send(adminId, 'Открытых заявок нет.');
    for (const p of list) await client.send(adminId, adminPayoutText(p), payoutButtons(p.id));
    return true;
  }
  if (command === '/admin' || command === '/help') {
    await client.send(adminId, ['Админ:', '/invite [заметка] — одноразовое приглашение', '/partners — партнёры и статистика', '/payouts — заявки на выплату'].join('\n'));
    return true;
  }
  return false;
};

const handleAdminCallback = async (client: MaxClient, adminId: number, payload: string) => {
  const [action, raw] = payload.split(':');
  const id = Number(raw);
  if (!Number.isInteger(id)) return false;
  if (action === 'adm_p') {
    const partner = partnerById(id);
    if (!partner) return true;
    await client.send(adminId, adminPartnerText(partner), [
      [{ type: 'callback', text: partner.active ? 'Отключить' : 'Включить', payload: `${partner.active ? 'adm_off' : 'adm_on'}:${partner.id}` }]
    ]);
    return true;
  }
  if (action === 'adm_off' || action === 'adm_on') {
    const partner = partnerById(id);
    if (!partner) return true;
    setPartnerActive(id, action === 'adm_on');
    await client.send(adminId, `${escapeHtml(partner.name)}: ${action === 'adm_on' ? 'доступ включён' : 'доступ отключён, новые переходы не засчитываются'}.`);
    return true;
  }
  if (action === 'po_paid' || action === 'po_rej') {
    const done = settlePayout(id, action === 'po_paid' ? 'paid' : 'rejected');
    if (!done) {
      const p = getPayout(id);
      await client.send(adminId, p ? `Заявка №${id} уже обработана: ${statusLabel[p.status]}.` : `Заявки №${id} нет.`);
      return true;
    }
    const partner = partnerById(done.partnerId);
    await client.send(adminId, `Заявка №${id}: ${statusLabel[done.status]}.`);
    if (partner) {
      const text =
        done.status === 'paid'
          ? `Выплата №${id} на ${money(done.amountKop)} отправлена. Пожалуйста, сформируйте чек в «Мой налог» и пришлите сюда ссылку на него (lknpd.nalog.ru/...).`
          : `Заявка №${id} отклонена, сумма вернулась на баланс. Проверьте реквизиты и подайте заявку снова, либо напишите администратору.`;
      await client.send(partner.maxUserId, text).catch(() => {});
    }
    return true;
  }
  return false;
};

// ——— Партнёр ———

const startInvite = async (client: MaxClient, maxUserId: number, name: string, code: string) => {
  const state = inviteState(code);
  if (state !== 'ok') {
    await client.send(maxUserId, state === 'used' ? 'Это приглашение уже использовано. Попросите у администратора новое.' : 'Приглашение не найдено. Проверьте ссылку.');
    return;
  }
  states.set(maxUserId, { kind: 'inn', invite: code, name });
  await client.send(
    maxUserId,
    [termsText(), '', 'Чтобы принять условия и зарегистрироваться, пришлите <b>ИНН самозанятого</b> (12 цифр).'].join('\n')
  );
};

const handleText = async (client: MaxClient, maxUserId: number, text: string, partner: RefPartner | null) => {
  const state = states.get(maxUserId);
  if (state?.kind === 'inn') {
    const inn = text.replace(/\D/g, '');
    if (!validInn(inn)) {
      await client.send(maxUserId, 'Это не похоже на ИНН физлица: нужно 12 цифр. Проверьте и пришлите ещё раз.');
      return;
    }
    const result = registerPartner({ invite: state.invite, maxUserId, name: state.name, inn });
    states.delete(maxUserId);
    if (!result.ok) {
      await client.send(maxUserId, result.reason === 'exists' ? 'Вы уже партнёр.' : 'Приглашение уже использовано. Попросите у администратора новое.');
      const existing = partnerByMax(maxUserId);
      if (existing) await sendCabinet(client, existing);
      return;
    }
    await notifyAdmins(client, `Новый партнёр: <b>${escapeHtml(result.partner.name)}</b> (ID ${result.partner.id}), ИНН ${inn}.`);
    await client.send(maxUserId, 'Готово, вы партнёр Фреи! Создайте ссылку и делитесь ей.');
    await sendCabinet(client, result.partner);
    return;
  }
  if (!partner) {
    await client.send(maxUserId, 'Партнёрская программа Фреи работает по приглашению. Если вы его получили, откройте бота по ссылке из приглашения.');
    return;
  }
  if (!partner.active) {
    await client.send(maxUserId, 'Доступ к партнёрской программе приостановлен. Свяжитесь с администратором.');
    return;
  }
  if (state?.kind === 'link') {
    const title = text.trim().slice(0, 40);
    states.delete(maxUserId);
    if (!title) return;
    const link = createLink(partner.id, title);
    if (!link) {
      await client.send(maxUserId, `Можно создать не больше ${MAX_LINKS} ссылок.`);
      return;
    }
    await client.send(maxUserId, [`Ссылка «${escapeHtml(link.title)}» готова:`, ...linkUrls(link.code)].join('\n'), cabinetButtons(listLinks(partner.id).length));
    return;
  }
  if (state?.kind === 'payout') {
    const details = text.trim();
    states.delete(maxUserId);
    if (details.length < 5) {
      await client.send(maxUserId, 'Укажите телефон и банк для СБП, например: +7 900 000-00-00, Т-Банк.');
      return;
    }
    const result = requestPayout(partner.id, details);
    if (!result.ok) {
      await client.send(maxUserId, result.reason === 'pending' ? 'У вас уже есть заявка в обработке.' : `Доступно меньше ${money(env.PARTNER_MIN_PAYOUT * 100)}.`);
      return;
    }
    await client.send(maxUserId, `Заявка №${result.payout.id} на ${money(result.payout.amountKop)} принята. Переведём в течение нескольких рабочих дней и сообщим здесь.`);
    await notifyAdmins(client, adminPayoutText(result.payout), payoutButtons(result.payout.id));
    return;
  }
  if (/lknpd\.nalog\.ru\//i.test(text)) {
    const url = text.match(/https?:\/\/\S+/)?.[0] ?? text.trim();
    const payout = attachReceipt(partner.id, url);
    if (!payout) {
      await client.send(maxUserId, 'Нет выплаты, к которой нужен чек.');
      return;
    }
    await client.send(maxUserId, `Спасибо, чек к выплате №${payout.id} получен.`);
    await notifyAdmins(client, `Чек по выплате №${payout.id} (${escapeHtml(partner.name)}): ${escapeHtml(url)}`);
    return;
  }
  await sendCabinet(client, partner);
};

const handlePartnerCallback = async (client: MaxClient, partner: RefPartner, payload: string) => {
  const id = partner.maxUserId;
  if (payload === 'cabinet') return sendCabinet(client, partner);
  if (payload === 'terms') return void (await client.send(id, termsText()));
  if (payload === 'links') return void (await client.send(id, linksText(partner.id), cabinetButtons(listLinks(partner.id).length)));
  if (payload === 'payouts') return void (await client.send(id, payoutsText(partner.id)));
  if (payload === 'link_new') {
    if (listLinks(partner.id).length >= MAX_LINKS) return void (await client.send(id, `Можно создать не больше ${MAX_LINKS} ссылок.`));
    states.set(id, { kind: 'link' });
    return void (await client.send(id, 'Как назвать ссылку? Например, название канала или поста (до 40 символов).'));
  }
  if (payload === 'payout') {
    if (pendingPayouts().some((p) => p.partnerId === partner.id)) return void (await client.send(id, 'У вас уже есть заявка в обработке.'));
    const amount = payoutAmountKop(partner.id);
    if (amount < env.PARTNER_MIN_PAYOUT * 100) {
      return void (await client.send(id, `Доступно к выводу ${money(amount)}. Вывод от ${money(env.PARTNER_MIN_PAYOUT * 100)}.`));
    }
    states.set(id, { kind: 'payout' });
    return void (await client.send(id, `К выводу ${money(amount)}. Пришлите одной строкой телефон и банк для перевода по СБП, например: +7 900 000-00-00, Т-Банк.`));
  }
};

const senderName = (u?: { first_name?: string; last_name?: string; name?: string }) =>
  [u?.first_name, u?.last_name].filter(Boolean).join(' ') || u?.name || '';

const handleUpdate = async (client: MaxClient, update: MaxUpdate) => {
  if (update.update_type === 'bot_started' && update.user?.user_id) {
    const maxUserId = update.user.user_id;
    const payload = update.payload ?? '';
    const partner = partnerByMax(maxUserId);
    if (partner) {
      if (partner.active) await sendCabinet(client, partner);
      else await client.send(maxUserId, 'Доступ к партнёрской программе приостановлен. Свяжитесь с администратором.');
      return;
    }
    if (payload.startsWith(INVITE_PREFIX)) return startInvite(client, maxUserId, senderName(update.user), payload.slice(INVITE_PREFIX.length));
    if (isAdmin(maxUserId)) return void (await handleAdminCommand(client, maxUserId, '/admin', ''));
    await client.send(maxUserId, 'Партнёрская программа Фреи работает по приглашению. Если вы его получили, откройте бота по ссылке из приглашения.');
    return;
  }
  if (update.update_type === 'message_created') {
    const maxUserId = update.message?.sender?.user_id;
    const text = update.message?.body?.text?.trim() ?? '';
    if (!maxUserId || !text) return;
    if (text.startsWith('/')) {
      const [raw, ...rest] = text.split(/\s+/);
      const command = raw.toLowerCase();
      states.delete(maxUserId);
      if (isAdmin(maxUserId) && (await handleAdminCommand(client, maxUserId, command, rest.join(' ')))) return;
      if (command === '/id') return void (await client.send(maxUserId, `Ваш ID: <code>${maxUserId}</code>`));
      if (command === '/start' && rest[0]?.startsWith(INVITE_PREFIX) && !partnerByMax(maxUserId)) {
        return startInvite(client, maxUserId, senderName(update.message?.sender), rest[0].slice(INVITE_PREFIX.length));
      }
    }
    const partner = partnerByMax(maxUserId);
    if (text.startsWith('/') && !states.has(maxUserId)) {
      if (partner?.active) return sendCabinet(client, partner);
      if (isAdmin(maxUserId)) return;
    }
    await handleText(client, maxUserId, text, partner);
    return;
  }
  if (update.update_type === 'message_callback') {
    const callback = update.callback;
    const maxUserId = callback?.sender?.user_id;
    if (!callback?.callback_id || !maxUserId) return;
    await client.answerCallback(callback.callback_id);
    const payload = callback.payload ?? '';
    if (isAdmin(maxUserId) && (await handleAdminCallback(client, maxUserId, payload))) return;
    const partner = partnerByMax(maxUserId);
    if (!partner?.active) return;
    await handlePartnerCallback(client, partner, payload);
  }
};

export const runPartnerBot = () => {
  const client = new MaxClient(env.PARTNER_BOT_TOKEN);
  return runMaxPolling(client, 'Партнёрский бот MAX', 'PARTNER_BOT_TOKEN', handleUpdate);
};
