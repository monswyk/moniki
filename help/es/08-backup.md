# Copia de seguridad y restauración

## Descargar una copia

Abre Ajustes y abre Copia de seguridad. La página lista cada área que puedes respaldar; necesitas derechos de administrador en al menos una. Elige un área y descarga su archivo. El archivo contiene la estructura, las páginas, las versiones y los adjuntos de esa área —y, si el área tiene vaults, sus carpetas, archivos, versiones, adjuntos y roles. Un vault también aparece por separado: con derechos de administrador sobre un vault puedes descargar solo ese vault, incluso con la función de vaults desactivada para tu tenant.

## Vaults en el archivo

Los archivos Markdown se guardan de forma legible: cada uno está como `.md` en su ruta real de carpeta, junto a un `.json` con versiones y datos de protección. Un archivo creado antes de los vaults se sigue restaurando —y nunca borra los vaults existentes.

## Restaurar una copia

Sube un archivo, revisa la vista previa de lo que se reemplazará y confirma con la palabra que se muestra. Antes de reemplazar nada, Moniki guarda el estado actual automáticamente como copia previa a la restauración.

## Cuidar los archivos

Un archivo de copia contiene datos de cuentas, incluidos hashes de contraseñas. Trátalo como una contraseña: guárdalo de forma segura y elimina las copias que ya no necesites.
