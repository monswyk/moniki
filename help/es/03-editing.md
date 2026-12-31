# Escribir páginas

## Editar directamente

Como editor o administrador escribes en cualquier página al instante: haz clic en el texto y teclea. No hay modo de edición ni botón de Listo; tus cambios se guardan y se comparten con tus compañeros automáticamente. Quienes solo leen, leen.

## El menú slash

En una línea vacía pulsa `/`. Se abre una rejilla con todos los tipos de bloque; teclear filtra, Enter inserta el bloque resaltado. El mismo menú ofrece órdenes de formato para la selección.

## Tipos de bloque

El editor ofrece, entre otros: títulos en cuatro niveles, párrafos, listas de viñetas, listas numeradas y de tareas, citas, bloques de código, tablas, imágenes, archivos adjuntos, paneles informativos en cuatro variantes, secciones desplegables, insignias de estado, un bloque de índice, líneas divisorias, bloques de dos columnas, diagramas de flujo Mermaid y diagramas de proceso BPMN.

## Dos columnas

El bloque de dos columnas divide la página en dos mitades, izquierda y derecha, en un reparto fijo del 50 %. Cada mitad contiene sus propios bloques y sigue las mismas reglas de edición que el resto de la página.

## Títulos

El título de la página está sobre el contenido y se edita en el sitio, igual que el texto de debajo.

## Archivos del vault

Un archivo Markdown de un vault se abre como una página wiki: el editor muestra el texto en bloques y el archivo sigue siendo Markdown. Si el archivo empieza con un encabezado de primer nivel, ese encabezado es el título; si no, el título muestra el nombre del archivo y nunca se escribe en él. Los cambios se guardan automáticamente unas mil quinientas milésimas de segundo después de la última pulsación y otra vez al salir de la página; abrir y cerrar un archivo no cambia nada. "Ver Markdown" muestra el texto guardado tal cual en fuente monoespaciada, con Copiar; un nuevo clic vuelve al editor. La frontmatter al inicio del archivo muestra una fila de propiedades: los valores simples (texto, número, fecha, lista) aparecen como chips con la grafía escrita en el archivo, un clic edita uno, «+» añade uno y el menú del chip lo elimina — al guardar solo se reescribe la línea de esa propiedad, todos los demás bytes del archivo quedan como estaban. El YAML demasiado complejo para un chip se muestra y se edita como texto. Sin frontmatter la fila está oculta; la entrada «Propiedades» del menú slash crea una. Los enlaces wiki como `[[tema]]` y las imágenes incrustadas aparecen en el texto y sobreviven a las ediciones alrededor; un clic abre el archivo de destino. Al escribir `[[` el editor sugiere archivos del vault por nombre y ruta (flechas o ratón) y escribe la forma más corta que sigue siendo única; un enlace cuyo destino falta queda marcado, y un clic ofrece crear el archivo. Las imágenes pegadas o soltadas se guardan como anexo en la misma carpeta y se escriben como `![[nombre]]` — en un conflicto de nombre la subida toma simplemente un nombre libre; los demás archivos se insertan como enlace. El botón «Versiones» de la barra de página cuenta las versiones guardadas: el panel las lista con autor y origen, muestra el diff de líneas entre dos versiones seleccionadas, y «Restaurar» escribe una versión antigua como versión nueva — no se pierde nada. Al final del documento, la sección plegada «Backlinks» lista los archivos que enlazan aquí, solo si los hay. Los lectores y los archivos en carpetas protegidas se abren en solo lectura, sin barra de herramientas. Si alguien más guardó mientras tanto, no se pierde nada: puedes recargar el estado actual o copiar tu propio texto antes de decidir. Los vaults están en vivo: si otra persona (o un agente) cambia el archivo mientras lo tienes abierto, el cambio aparece al instante: se carga el texto nuevo, los bloques cambiados se resaltan brevemente y la barra de página indica el nuevo autor; el árbol muestra las entradas nuevas, renombradas, movidas y borradas sin recargar. Si tienes cambios sin guardar, Moniki fusiona bloque a bloque: los bloques que no tocaste se fusionan y guardan solos; si ambos cambiasteis el mismo bloque, queda el texto guardado y el tuyo aparece encima como bloque marcado con «Use mine» y «Discard». Si el archivo se borró mientras estaba abierto, el mensaje ofrece «Restore» (si está permitido) y «Copy my text».
