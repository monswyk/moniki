# Tokens y acceso de IA

## Tokens de API

Abre Ajustes y abre Tokens de API. Crea un token personal, opcionalmente con fecha de caducidad. El secreto se muestra exactamente una vez: cópialo enseguida a tu herramienta; un token solo puede revocarse después, nunca volver a leerse. Los administradores de tenant ven además todos los tokens de su tenant y pueden revocarlos.

## Conectar un cliente MCP

Moniki habla MCP (Model Context Protocol). Indica a tu cliente MCP la dirección de esta instancia de Moniki seguida de `/mcp` y autentícalo con tu token de API como token bearer. El cliente lee y escribe contenido igual que tú; un token actúa como tú, así que crea uno por herramienta y revócalo cuando la herramienta desaparezca.
