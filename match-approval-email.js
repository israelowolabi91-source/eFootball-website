const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (character) => ({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;'
})[character]);

const subjectPart = (value) => String(value ?? 'Player').replace(/[\r\n]+/g, ' ').trim().slice(0, 80) || 'Player';

const createApprovedMatchEmail = ({
  baseUrl,
  recipientName,
  recipientEmail,
  challengerEmail,
  challengerTag,
  opponentTag,
  challengerScore,
  opponentScore,
  ranked,
  ratingChanges,
  farmCapApplied,
  approvedAt,
  outcomeNote,
  link
}) => {
  const challenger = String(challengerTag || 'Player');
  const opponent = String(opponentTag || 'Player');
  const score = `${challengerScore}–${opponentScore}`;
  const matchType = ranked ? 'Ranked match' : 'Friendly match';
  const recipientIsChallenger = String(recipientEmail || '').toLowerCase() === String(challengerEmail || '').toLowerCase();
  const ownChange = recipientIsChallenger ? ratingChanges?.challenger : ratingChanges?.opponent;
  const ratingSummary = !ranked
    ? 'Friendly result · no XP change'
    : Number.isFinite(ownChange)
      ? `Your XP ${ownChange > 0 ? '+' : ''}${ownChange}`
      : farmCapApplied
        ? 'Ranked result · daily XP limit reached'
        : 'Ranked result · no XP change';
  const approvedTime = Date.parse(approvedAt);
  const formattedTime = Number.isFinite(approvedTime)
    ? `${new Date(approvedTime).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' })} UTC`
    : 'Just approved';
  const logoUrl = new URL('/favicon.png', baseUrl).href;
  const subject = `Match result approved: ${subjectPart(challenger)} ${score} ${subjectPart(opponent)}`;
  const resultLine = `${challenger} ${score} ${opponent}`;
  const note = outcomeNote ? `<p style="margin:18px 0 0;color:#52647c;font-size:14px;line-height:1.6">${escapeHtml(outcomeNote)}</p>` : '';

  return {
    subject,
    text: [
      `Hi ${recipientName || 'player'},`,
      '',
      `Your ${matchType.toLowerCase()} result is approved.`,
      resultLine,
      ratingSummary,
      `${matchType} · Approved ${formattedTime}`,
      outcomeNote || '',
      '',
      `View your private match: ${link}`,
      'This private link is for you only. Do not forward it.'
    ].filter(Boolean).join('\n'),
    html: `
      <div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent">${escapeHtml(`Approved result: ${resultLine} · ${ratingSummary}`)}</div>
      <div style="margin:0;padding:28px 12px;background:#eef2f7;font-family:Arial,Helvetica,sans-serif;color:#15243b">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:640px;margin:0 auto;border-collapse:separate;background:#fff;border:1px solid #dce4ee;border-radius:18px;overflow:hidden">
          <tr>
            <td style="padding:22px 26px;background:#071a31;border-bottom:4px solid #f4b72f">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="border-collapse:collapse">
                <tr>
                  <td width="58" valign="middle"><img src="${escapeHtml(logoUrl)}" width="48" height="48" alt="Tim eFootball League logo" style="display:block;width:48px;height:48px;border:2px solid #f4b72f;border-radius:13px;background:#10294b"></td>
                  <td valign="middle" style="padding-left:12px">
                    <p style="margin:0;color:#f4c85e;font-size:11px;font-weight:bold;letter-spacing:2px">TIM EFOOTBALL LEAGUE</p>
                    <p style="margin:5px 0 0;color:#fff;font-size:19px;font-weight:bold;line-height:1.3">Official match update</p>
                  </td>
                  <td align="right" valign="middle"><span style="display:inline-block;padding:7px 10px;border:1px solid rgba(244,200,94,.45);border-radius:999px;color:#ffe29a;font-size:10px;font-weight:bold;letter-spacing:1px">APPROVED</span></td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td style="padding:28px 26px">
              <p style="margin:0 0 8px;color:#52647c;font-size:14px">Hi ${escapeHtml(recipientName || 'player')},</p>
              <h1 style="margin:0;color:#10294b;font-size:25px;line-height:1.25">Your result is official.</h1>
              <p style="margin:10px 0 22px;color:#52647c;font-size:14px;line-height:1.6">The league approved your ${escapeHtml(matchType.toLowerCase())}. Your match record has been updated.</p>
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="border-collapse:separate;border-spacing:0;background:#0b1d32;border:1px solid #1e3857;border-radius:14px">
                <tr><td colspan="3" align="center" style="padding:16px 12px 4px;color:#f4c85e;font-size:10px;font-weight:bold;letter-spacing:1.6px">${escapeHtml(matchType.toUpperCase())}</td></tr>
                <tr>
                  <td width="39%" align="center" style="padding:12px 8px 18px;color:#fff;font-size:14px;font-weight:bold;line-height:1.35;overflow-wrap:anywhere">${escapeHtml(challenger)}</td>
                  <td width="22%" align="center" style="padding:12px 2px 18px;color:#ffe29a;font-size:30px;font-weight:bold;white-space:nowrap">${escapeHtml(score)}</td>
                  <td width="39%" align="center" style="padding:12px 8px 18px;color:#fff;font-size:14px;font-weight:bold;line-height:1.35;overflow-wrap:anywhere">${escapeHtml(opponent)}</td>
                </tr>
              </table>
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin-top:14px;border-collapse:separate;background:#f5f8fc;border:1px solid #e2e9f2;border-radius:11px">
                <tr>
                  <td style="padding:14px 16px">
                    <p style="margin:0;color:#15243b;font-size:14px;font-weight:bold">${escapeHtml(ratingSummary)}</p>
                    <p style="margin:5px 0 0;color:#66758a;font-size:12px;line-height:1.5">Approved ${escapeHtml(formattedTime)}</p>
                  </td>
                </tr>
              </table>
              ${note}
              <p style="margin:24px 0;text-align:center"><a href="${escapeHtml(link)}" style="display:inline-block;padding:14px 23px;background:#f4b72f;color:#07152d;text-decoration:none;font-weight:bold;font-size:14px;border-radius:9px">View your match</a></p>
              <p style="margin:0;color:#66758a;font-size:12px;line-height:1.6">This private link is for you only. Do not forward it. If you did not expect this update, contact your league administrator.</p>
            </td>
          </tr>
          <tr><td style="padding:15px 26px;background:#f8fafc;border-top:1px solid #e5ebf2;color:#8290a2;font-size:11px;line-height:1.5">Tim eFootball League · Verified match result notification</td></tr>
        </table>
      </div>
    `
  };
};

module.exports = { createApprovedMatchEmail };
