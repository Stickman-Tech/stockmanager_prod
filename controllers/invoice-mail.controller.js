const path = require("path");
const ejs = require("ejs");
const nodemailer = require("nodemailer");

// Simple email regex for validation
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function validateEmail(email) {
  return typeof email === "string" && EMAIL_REGEX.test(email.trim());
}

// Create Nodemailer OAuth2 Transporter
function getTransporter() {
  const clientId = process.env.NODEMAILER_GOOGLE_CLIENT_ID;
  const clientSecret = process.env.NODEMAILER_GOOGLE_CLIENT_SECRET;
  const refreshToken = process.env.NODEMAILER_GOOGLE_REFRESH_TOKEN;
  const user = process.env.NODEMAILER_GOOGLE_EMAIL;

  if (!clientId || !clientSecret || !refreshToken || !user) {
    throw new Error(
      "Google OAuth2 email credentials are not fully configured on the server.",
    );
  }

  return nodemailer.createTransport({
    service: "gmail",
    auth: {
      type: "OAuth2",
      user: user.trim(),
      clientId: clientId.trim(),
      clientSecret: clientSecret.trim(),
      refreshToken: refreshToken.trim(),
    },
  });
}

exports.sendInvoiceEmail = async (req, res, next) => {
  try {
    const {
      sender,
      recipients,
      subject,
      message,
      invoiceNumber,
      customerName,
      orderId,
      issuedOn,
      totalAmount,
      attachments = [],
    } = req.body;

    // 1. Resolve sender (optional - defaults to configured Google email)
    const googleUser = process.env.NODEMAILER_GOOGLE_EMAIL;
    const senderEmail =
      sender && validateEmail(sender) ? sender.trim() : googleUser;

    // 2. Validate recipients
    let recipientList = [];
    if (Array.isArray(recipients)) {
      recipientList = recipients.map((r) => String(r).trim()).filter(Boolean);
    } else if (typeof recipients === "string") {
      recipientList = recipients
        .split(/[,;]+/)
        .map((r) => r.trim())
        .filter(Boolean);
    }

    if (recipientList.length === 0) {
      const error = new Error(
        "At least one recipient email address is required.",
      );
      error.statusCode = 400;
      error.title = "Missing Recipients";
      throw error;
    }

    for (const email of recipientList) {
      if (!validateEmail(email)) {
        const error = new Error(`Invalid recipient email address: "${email}"`);
        error.statusCode = 400;
        error.title = "Invalid Recipient";
        throw error;
      }
    }

    // 3. Process attachments (base64 or data URI to buffer)
    const processedAttachments = (attachments || []).map((att, index) => {
      const filename = att.filename || `invoice-page-${index + 1}.png`;
      let rawContent = att.content || att.base64 || "";

      if (typeof rawContent === "string" && rawContent.startsWith("data:")) {
        const commaIndex = rawContent.indexOf(",");
        if (commaIndex !== -1) {
          rawContent = rawContent.slice(commaIndex + 1);
        }
      }

      const buffer = Buffer.isBuffer(rawContent)
        ? rawContent
        : Buffer.from(rawContent, "base64");

      return {
        filename,
        content: buffer,
        contentType: att.contentType || "image/png",
      };
    });

    // 4. Render HTML email template using EJS
    const templatePath = path.join(__dirname, "../templates/invoice-email.ejs");
    const htmlContent = await ejs.renderFile(templatePath, {
      invoiceNumber: invoiceNumber || "",
      customerName: customerName || "",
      orderId: orderId || "",
      issuedOn: issuedOn || "",
      totalAmount: totalAmount,
      message: message || "",
      attachmentCount: processedAttachments.length,
    });

    // 5. Send email via Nodemailer
    const transporter = getTransporter();

    const mailOptions = {
      from: `"Marvans Mobiles" <${googleUser}>`,
      replyTo: senderEmail,
      to: recipientList.join(", "),
      subject: subject || `Invoice ${invoiceNumber || ""} from Marvans`,
      html: htmlContent,
      attachments: processedAttachments,
    };

    const info = await transporter.sendMail(mailOptions);

    console.log("Invoice email sent successfully:", info.messageId);

    return res.status(200).json({
      success: true,
      message: "Invoice email sent successfully",
      messageId: info.messageId,
      recipientCount: recipientList.length,
      pageCount: processedAttachments.length,
      sentAt: new Date().toISOString(),
    });
  } catch (error) {
    console.error("Error sending invoice email:", error);
    if (!error.statusCode) {
      error.statusCode = 500;
      error.title = "Email Sending Failed";
    }
    next(error);
  }
};
