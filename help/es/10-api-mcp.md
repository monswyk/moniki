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

## Conectar Claude Desktop

Claude Desktop se conecta mediante una extensión de escritorio — sin Node.js ni dirección pública.
En «MCP y API» pulsa «Descargar extensión» para obtener `moniki.mcpb`. En Claude Desktop abre
Ajustes > Extensiones, añade el archivo e introduce la dirección de tu instancia (con o sin `/mcp`)
junto con un token de la página. Si Moniki usa un certificado de una autoridad de certificación
interna, señala en el ajuste opcional del certificado CA ese archivo. La extensión solo reenvía
peticiones, así que las nuevas herramientas de Moniki aparecen sin nueva extensión; con un token de
solo lectura Claude Desktop solo puede leer.

## Gestionar vaults

Abra Ajustes y abra Vaults, listado después de Copias de seguridad; la página solo es visible para
los administradores de tenant. Active «Usar vaults en el tenant <nombre>» — está desactivado de
forma predeterminada. Al desactivarlo, una confirmación breve pregunta: los agentes pierden el
acceso, todos los archivos se conservan. Mientras el interruptor esté apagado, la página solo muestra
el interruptor y su explicación.

Con los vaults activados, la página lista cada vault con su nombre, el número de archivos, los
agentes con acceso y el último cambio con hora y autor. Los agentes con acceso son los usuarios con
un rol sobre el vault, excluidos los administradores de tenant; más de tres se muestran como `+n`.
Por vault: Renombrar, Gestionar acceso, Exportar y Eliminar — Eliminar confirma y mueve el vault a
la papelera de vaults, donde puede restaurarlo o borrarlo definitivamente.

«Nuevo vault» solo pide un nombre. «Gestionar acceso» concede a usuarios y grupos el rol admin,
editor o reader, y añade, cambia y elimina estos accesos. Como dice la pista de la página: dé a cada
agente un usuario propio y un token propio en Ajustes > MCP y API.

«Importar carpeta» acepta un archivo ZIP o una carpeta elegida en el navegador, que el navegador
empaqueta en un ZIP. El destino es un vault nuevo o existente; primero se ejecuta una comprobación y
luego elige qué hacer con los archivos existentes: omitir, reemplazar o conservar ambos. La
importación muestra progreso y termina en un informe.

## Agentes y vaults

Cuando el tenant tiene los vaults activados, un agente trabaja en un vault como en una carpeta de
archivos. Las herramientas reciben un vault (nombre o id) y una ruta: `list_vaults`, `vault_list`,
`vault_read`, `vault_write`, `vault_edit`, `vault_append`, `vault_mkdir`, `vault_move`,
`vault_delete` y `vault_restore`, `vault_search`, `vault_backlinks`, `vault_history` y
`vault_read_version`. Cada reemplazo indica el hash del contenido leído por última vez; un hash
obsoleto responde `version_conflict` con el actual, y `vault_edit` solo cambia texto que aparece
exactamente una vez. Los errores indican rutas parecidas y el paso que falta para que el agente
continúe. Un archivo individual también se lee como recurso `moniki://vault/<id del vault>/<ruta>`.
Los roles del vault y las carpetas protegidas rigen como en la aplicación; con un token de solo
lectura las herramientas de escritura ni siquiera se ofrecen.
