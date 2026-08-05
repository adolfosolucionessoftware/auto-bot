const express = require("express");
const bodyParser = require("body-parser");
const Anthropic = require("@anthropic-ai/sdk");
const http = require("http");
const { Server } = require("socket.io");
require("dotenv").config();

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(bodyParser.urlencoded({ extended: false }));
app.use(bodyParser.json());
app.use(express.static("public"));

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

const twilioClient = require("twilio")(
  process.env.TWILIO_ACCOUNT_SID,
  process.env.TWILIO_AUTH_TOKEN
);
const TWILIO_WHATSAPP_FROM = process.env.TWILIO_WHATSAPP_FROM; // ej: "whatsapp:+14155238886"

// ============================================================
// CONFIGURACIÓN DEL CONSULTORIO — edita esto para cada cliente
// ============================================================
const CONSULTORIO = {
  nombre: "AutoMax Motors",
  horario: "Lunes a Sábado de 9:00 am a 7:00 pm, Domingos de 10:00 am a 3:00 pm",
  ubicacion: "Blvd. Tepic-Xalisco 850, Tepic, Nayarit",
  telefono_contacto: "311-000-0000",
  tratamientos: "autos nuevos y seminuevos, planes de financiamiento, trade-in (recompra de tu auto actual), garantía extendida",
  precios_nota: "Los precios varían según el modelo y las promociones vigentes. Un asesor te puede dar una cotización exacta y agendar una prueba de manejo sin costo.",
};

// ============================================================
// MOTOR DE REGLAS — respuestas instantáneas para lo común
// ============================================================
function matchRule(text) {
  const t = text.toLowerCase();

  if (/horario|abren|cierran|a qu[eé] hora/.test(t)) {
    return `Nuestro horario de atención es: ${CONSULTORIO.horario}. 😊`;
  }
  if (/d[oó]nde|ubicaci[oó]n|direcci[oó]n|c[oó]mo llegar/.test(t)) {
    return `Estamos ubicados en: ${CONSULTORIO.ubicacion}. ¡Te esperamos!`;
  }
  if (/precio|costo|cu[aá]nto cuesta|cu[aá]nto vale/.test(t)) {
    return `${CONSULTORIO.precios_nota} ¿Qué modelo te interesa?`;
  }
  if (/^(hola+|buenas( d[ií]as| tardes| noches)?|buen d[ií]a|qu[eé] tal)\W*$/.test(t)) {
    return `¡Hola! Bienvenido a ${CONSULTORIO.nombre} 🚗. ¿En qué puedo ayudarte hoy?`;
  }
  if (/prueba de manejo|test drive/.test(t)) {
    return `¡Con gusto! Las pruebas de manejo son sin costo. ¿Qué modelo te gustaría probar y qué día te queda bien?`;
  }

  return null; // no hubo match → pasa a la IA
}

// ============================================================
// FALLBACK CON IA — para todo lo que no cubren las reglas
// ============================================================
async function respuestaIA(mensajeUsuario, historial) {
  const systemPrompt = `Eres el asesor de ventas virtual de ${CONSULTORIO.nombre}, una agencia de autos.
Tono: amable, profesional, entusiasta pero no insistente, en español de México. Respuestas breves (2-4 líneas), como mensajes reales de WhatsApp, no como un informe.
Manejan: ${CONSULTORIO.tratamientos}.
Tu trabajo es responder dudas sobre modelos, financiamiento y ayudar a agendar una prueba de manejo, pero AÚN NO tienes acceso al inventario real ni a precios exactos — si el cliente quiere una cotización o agendar, pide su nombre y qué modelo le interesa, y dile que un asesor humano le confirma disponibilidad y precio exacto en breve.
Nunca inventes precios exactos, descuentos, ni disponibilidad de inventario específico.
Si no sabes algo, dilo con naturalidad y ofrece que un humano lo contacte.`;

  const response = await anthropic.messages.create({
    model: "claude-sonnet-4-5",
    max_tokens: 300,
    system: systemPrompt,
    messages: [...historial, { role: "user", content: mensajeUsuario }],
  });

  return response.content
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("\n");
}

// ============================================================
// MEMORIA DE CONVERSACIÓN (en memoria, por número de teléfono)
// Para producción real esto debería ser una base de datos (Redis/Postgres)
// ============================================================
const historiales = new Map();

function getHistorial(numero) {
  if (!historiales.has(numero)) historiales.set(numero, []);
  return historiales.get(numero);
}

function guardarTurno(numero, role, content) {
  const h = getHistorial(numero);
  h.push({ role, content });
  // Limitar historial a los últimos 10 mensajes para no crecer sin control
  if (h.length > 10) h.splice(0, h.length - 10);
}

// ============================================================
// PAUSA DEL BOT — cuando la recepcionista toma el control manual
// de una conversación, el bot deja de responder automáticamente
// hasta que ella lo reactive.
// ============================================================
const conversacionesPausadas = new Set();

// ============================================================
// WEBHOOK DE TWILIO — WhatsApp
// ============================================================
app.post("/webhook/whatsapp", async (req, res) => {
  const from = req.body.From; // ej: "whatsapp:+5213111234567"
  const mensaje = (req.body.Body || "").trim();

  console.log(`[IN] ${from}: ${mensaje}`);
  io.emit("nuevo_mensaje", { numero: from, autor: "paciente", texto: mensaje, hora: new Date().toISOString() });

  // Si la recepcionista pausó esta conversación, el bot no contesta —
  // solo se guarda el mensaje y se muestra en el panel para que ella responda.
  if (conversacionesPausadas.has(from)) {
    guardarTurno(from, "user", mensaje);
    return res.set("Content-Type", "text/xml").send(`<?xml version="1.0" encoding="UTF-8"?><Response></Response>`);
  }

  const respuestaRegla = matchRule(mensaje);
  let respuesta;

  if (respuestaRegla) {
    respuesta = respuestaRegla;
    // Guardamos también los turnos de regla, para que si la conversación
    // pasa después a la IA, esta tenga el contexto completo y no "olvide" nada.
    guardarTurno(from, "user", mensaje);
    guardarTurno(from, "assistant", respuesta);
  } else {
    try {
      const historial = getHistorial(from);
      respuesta = await respuestaIA(mensaje, historial);
      guardarTurno(from, "user", mensaje);
      guardarTurno(from, "assistant", respuesta);
    } catch (err) {
      console.error("Error IA:", err);
      respuesta = "Disculpa, tuve un problema técnico. Por favor intenta de nuevo en un momento.";
    }
  }

  console.log(`[OUT] ${from}: ${respuesta}`);
  io.emit("nuevo_mensaje", { numero: from, autor: "bot", texto: respuesta, hora: new Date().toISOString() });

  // Respuesta en formato TwiML para Twilio
  res.set("Content-Type", "text/xml");
  res.send(`<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Message>${escapeXml(respuesta)}</Message>
</Response>`);
});

function escapeXml(str) {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

// ============================================================
// PANEL EN TIEMPO REAL
// ============================================================
const DASHBOARD_PASSWORD = process.env.DASHBOARD_PASSWORD || "dental2026";

app.get("/dashboard/conversaciones", (req, res) => {
  if (req.query.clave !== DASHBOARD_PASSWORD) {
    return res.status(401).json({ error: "Clave incorrecta" });
  }
  const data = {};
  for (const [numero, mensajes] of historiales.entries()) {
    data[numero] = mensajes.map((m) => ({
      autor: m.role === "user" ? "paciente" : "bot",
      texto: m.content,
    }));
  }
  res.json({ conversaciones: data, pausadas: Array.from(conversacionesPausadas) });
});

// La recepcionista manda un mensaje real al paciente desde el panel.
// Al hacerlo, la conversación se pausa automáticamente para que el bot
// no responda encima de lo que ella está escribiendo.
app.post("/dashboard/enviar", async (req, res) => {
  if (req.query.clave !== DASHBOARD_PASSWORD) {
    return res.status(401).json({ error: "Clave incorrecta" });
  }
  const { numero, texto } = req.body;
  if (!numero || !texto) return res.status(400).json({ error: "Falta número o texto" });

  try {
    await twilioClient.messages.create({
      from: TWILIO_WHATSAPP_FROM,
      to: numero,
      body: texto,
    });
    conversacionesPausadas.add(numero);
    guardarTurno(numero, "assistant", texto);
    io.emit("nuevo_mensaje", { numero, autor: "humano", texto, hora: new Date().toISOString() });
    io.emit("estado_pausa", { numero, pausada: true });
    res.json({ ok: true });
  } catch (err) {
    console.error("Error enviando mensaje manual:", err);
    res.status(500).json({ error: "No se pudo enviar el mensaje" });
  }
});

// Pausar manualmente, sin necesidad de enviar un mensaje primero
app.post("/dashboard/pausar", (req, res) => {
  if (req.query.clave !== DASHBOARD_PASSWORD) {
    return res.status(401).json({ error: "Clave incorrecta" });
  }
  const { numero } = req.body;
  conversacionesPausadas.add(numero);
  io.emit("estado_pausa", { numero, pausada: true });
  res.json({ ok: true });
});

// Reactivar el bot para que vuelva a responder automáticamente a esta conversación
app.post("/dashboard/reactivar", (req, res) => {
  if (req.query.clave !== DASHBOARD_PASSWORD) {
    return res.status(401).json({ error: "Clave incorrecta" });
  }
  const { numero } = req.body;
  conversacionesPausadas.delete(numero);
  io.emit("estado_pausa", { numero, pausada: false });
  res.json({ ok: true });
});

app.get("/dashboard", (req, res) => res.sendFile(__dirname + "/public/dashboard.html"));

app.get("/", (req, res) => res.send("DentalAI Bot está corriendo ✅"));

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Servidor escuchando en puerto ${PORT}`));
