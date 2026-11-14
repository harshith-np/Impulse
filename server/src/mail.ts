import nodemailer from "nodemailer";

export interface Mail { to: string; subject: string; text: string }
export interface Mailer { send(mail: Mail): Promise<void> }

// With SMTP_URL set, mail goes out over SMTP (Mailpit in dev/UAT, a real provider in prod).
// Without it, the message is written to the log so links are still reachable in local development.
export function createMailer(opts: { smtpUrl?: string; from: string; log: (msg: string) => void }): Mailer {
  if (!opts.smtpUrl) {
    return { async send(mail) { opts.log(`[mail not sent: SMTP_URL unset] to=${mail.to} subject="${mail.subject}"\n${mail.text}`); } };
  }
  const transport = nodemailer.createTransport(opts.smtpUrl);
  return { async send(mail) { await transport.sendMail({ from: opts.from, ...mail }); } };
}
