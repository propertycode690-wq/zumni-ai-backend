import nodemailer from 'nodemailer';
import { config } from '../config/index.js';

export class EmailService {
  static _getSmtpConfig() {
    const host = (process.env.SMTP_HOST || '').trim();
    const port = Number(process.env.SMTP_PORT || 587);
    const secure =
      process.env.SMTP_SECURE !== undefined
        ? String(process.env.SMTP_SECURE).toLowerCase() === 'true'
        : port === 465;
    const user = (process.env.SMTP_USER || '').trim();
    const pass = (process.env.SMTP_PASS || '').trim();
    const from = (process.env.SMTP_FROM || user || 'no-reply@zunme.ai').trim();

    return { host, port, secure, user, pass, from };
  }

  static isConfigured() {
    const { host, user, pass } = EmailService._getSmtpConfig();
    return Boolean(host && user && pass);
  }

  static _createTransporter() {
    const { host, port, secure, user, pass } = EmailService._getSmtpConfig();
    return nodemailer.createTransport({
      host,
      port,
      secure,
      auth: { user, pass }
    });
  }

  static getFrontendBaseUrl() {
    const raw = (process.env.FRONTEND_URL || config.frontendUrl || 'http://localhost:5173').trim();
    return raw.replace(/\/+$/, '');
  }

  static async sendPasswordResetEmail({ to, name, resetUrl, expiresMinutes = 30 }) {
    if (!EmailService.isConfigured()) {
      const err = new Error('Password recovery email service (SMTP) is not configured on this server.');
      err.statusCode = 503;
      err.code = 'EMAIL_SERVICE_UNCONFIGURED';
      throw err;
    }

    const { from } = EmailService._getSmtpConfig();
    const transporter = EmailService._createTransporter();
    const displayName = (name || 'there').trim();

    const subject = 'Reset your Zunme AI password';
    const text = [
      `Hi ${displayName},`,
      '',
      'We received a request to reset your Zunme AI account password.',
      `Use the link below within ${expiresMinutes} minutes to set a new password:`,
      '',
      resetUrl,
      '',
      'If you did not request a password reset, you can safely ignore this email.'
    ].join('\n');

    const html = `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 560px; margin: 0 auto; padding: 24px; color: #111625;">
        <h2 style="margin: 0 0 12px; color: #111625;">Reset your Zunme AI password</h2>
        <p style="margin: 0 0 16px; color: #475569; line-height: 1.5;">
          Hi ${displayName.replace(/[<>&"']/g, '')}, we received a request to reset the password for your Zunme AI account.
        </p>
        <p style="margin: 24px 0;">
          <a href="${resetUrl}" style="display: inline-block; background: #6E56CF; color: #FFFFFF; text-decoration: none; font-weight: 600; padding: 12px 22px; border-radius: 10px;">
            Reset Password
          </a>
        </p>
        <p style="margin: 0 0 12px; font-size: 13px; color: #64748B; line-height: 1.5;">
          This link expires in ${expiresMinutes} minutes and can only be used once. If the button does not work, copy and paste this URL into your browser:
        </p>
        <p style="margin: 0 0 20px; font-size: 12px; color: #475569; word-break: break-all;">${resetUrl}</p>
        <p style="margin: 0; font-size: 12px; color: #94A3B8;">
          If you did not request this reset, you can safely ignore this email.
        </p>
      </div>
    `;

    await transporter.sendMail({
      from,
      to,
      subject,
      text,
      html
    });
  }
}
