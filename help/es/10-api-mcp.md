# Tokens y acceso de IA

## MCP y API

Abre Ajustes y abre MCP y API. Crea un token personal con nombre, acceso y opcionalmente fecha de
caducidad. «Solo lectura» viene predefinido y no puede cambiar nada; «Acceso completo» solo
cuando un programa deba escribir de verdad. El secreto se muestra exactamente una vez: cópialo
enseguida a tu herramienta; un token solo puede revocarse después, nunca volver a leerse. Los
administradores de tenant ven además todos los tokens de su tenant y pueden apagar el acceso MCP
del tenant; los clientes conectados lo pierden al instante.

## Conectar un cliente MCP

Moniki habla MCP (Model Context Protocol). El bloque «Conectar un cliente» muestra la dirección
de esta instancia con `/mcp`, el header Authorization y un comando de Claude Code listo, cada uno con
botón de copiar; auténticate con tu token como token bearer. El cliente lee contenido igual que
tú; con un token de acceso completo también puede escribir. Un token actúa como tú: crea
uno por herramienta, prefiere solo lectura y revócalo cuando la herramienta desaparezca. Para la
API normal los tokens siguen funcionando aunque MCP esté apagado.
