export async function sendBrevoEmail(input: {
  to: string;
  subject: string;
  text: string;
}): Promise<void> {
  const apiKey = process.env.BREVO_API_KEY?.trim();
  if (!apiKey) {
    throw new Error("Brevo is not configured.");
  }
  const senderEmail = process.env.BREVO_SENDER_EMAIL?.trim() || "hello@stillgood.ng";
  const senderName = process.env.BREVO_SENDER_NAME?.trim() || "Stillgood";
  const response = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: {
      accept: "application/json",
      "api-key": apiKey,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      sender: { email: senderEmail, name: senderName },
      to: [{ email: input.to }],
      subject: input.subject,
      textContent: input.text,
    }),
  });
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 300);
    throw new Error(`Brevo rejected the email (${response.status}): ${detail}`);
  }
}
