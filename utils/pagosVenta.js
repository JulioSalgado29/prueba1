const METODOS_BASE = ['Efectivo', 'Yape', 'Plin', 'Transferencia', 'POS'];

const COMBINADOS = {
    'Efectivo y Yape': ['Efectivo', 'Yape'],
    'Efectivo y Plin': ['Efectivo', 'Plin'],
    'Efectivo y Transferencia': ['Efectivo', 'Transferencia'],
    'Efectivo y POS': ['Efectivo', 'POS'],
};

// Se compara en céntimos para evitar errores de decimales (0.1 + 0.2)
const aCentimos = (valor) => Math.round(Number(valor) * 100);

function componentesDe(metodoPago) {
    if (METODOS_BASE.includes(metodoPago)) return [metodoPago];
    return Object.prototype.hasOwnProperty.call(COMBINADOS, metodoPago)
        ? COMBINADOS[metodoPago]
        : null;
}

class ErrorPagos extends Error {
    constructor(mensaje) {
        super(mensaje);
        this.status = 400;
    }
}

/**
 * Devuelve las filas [{ metodo_pago, monto }] que deben guardarse.
 *  - Si llega `pagos`: se valida.
 *  - Si NO llega (app antigua) y el método es simple: todo el total a ese método.
 *  - Si NO llega y es combinado: [] (no se puede adivinar el reparto).
 */
function resolverPagos(pagos, metodoPago, total) {
    const componentes = componentesDe(metodoPago);
    const totalC = aCentimos(total);

    if (pagos === undefined || pagos === null) {
        if (componentes && componentes.length === 1 && totalC > 0) {
            return [{ metodo_pago: metodoPago, monto: (totalC / 100).toFixed(2) }];
        }
        return [];
    }

    if (!Array.isArray(pagos)) throw new ErrorPagos('El campo pagos debe ser una lista.');
    if (!componentes) throw new ErrorPagos(`Método de pago no reconocido: ${metodoPago}`);
    if (!Number.isFinite(totalC) || totalC < 0) throw new ErrorPagos('Precio total no válido.');

    const usados = new Set();
    let suma = 0;

    const filas = pagos.map((p) => {
        const metodo = p && p.metodo_pago;
        const montoC = aCentimos(p && p.monto);

        if (!componentes.includes(metodo)) {
            throw new ErrorPagos(`El método "${metodo}" no corresponde a "${metodoPago}".`);
        }
        if (usados.has(metodo)) throw new ErrorPagos(`Método repetido en el desglose: ${metodo}`);
        if (!Number.isFinite(montoC) || montoC <= 0) {
            throw new ErrorPagos(`Monto no válido para ${metodo}.`);
        }

        usados.add(metodo);
        suma += montoC;
        return { metodo_pago: metodo, monto: (montoC / 100).toFixed(2) };
    });

    if (suma !== totalC) {
        throw new ErrorPagos(
            `El desglose (S/ ${(suma / 100).toFixed(2)}) no coincide con el total (S/ ${(totalC / 100).toFixed(2)}).`
        );
    }
    return filas;
}

/** Inserta el desglose. Usar el MISMO client de la transacción. */
async function insertarPagos(client, { idFilaVenta, idVenta, filas }) {
    for (const f of filas) {
        await client.query(
            `INSERT INTO venta_pago (id_fila_venta, id_venta, metodo_pago, monto)
             VALUES ($1, $2, $3, $4)`,
            [idFilaVenta, idVenta, f.metodo_pago, f.monto]
        );
    }
}

/**
 * Para la edición. `ventaAntigua` es la fila_venta ANTES del UPDATE.
 * Si no llega `pagos` y no cambiaron método ni total, no se toca el desglose.
 */
async function actualizarPagos(client, { ventaAntigua, pagos, metodoPago, total }) {
    const sinPagos = pagos === undefined || pagos === null;
    const sinCambios =
        ventaAntigua.metodo_pago === metodoPago &&
        aCentimos(ventaAntigua.precio_venta_total) === aCentimos(total);

    if (sinPagos && sinCambios) return;

    const filas = resolverPagos(pagos, metodoPago, total);

    await client.query('DELETE FROM venta_pago WHERE id_fila_venta = $1', [
        ventaAntigua.id_fila_venta,
    ]);
    await insertarPagos(client, {
        idFilaVenta: ventaAntigua.id_fila_venta,
        idVenta: ventaAntigua.id_venta,
        filas,
    });
}

module.exports = { resolverPagos, insertarPagos, actualizarPagos };