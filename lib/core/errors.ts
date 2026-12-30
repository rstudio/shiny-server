/**
 * Concept derived from Dustin Senos.
 * http://dustinsenos.com/articles/customErrorsInNode
**/
class AbstractError extends Error {
  constructor(msg?: string) {
    super(msg || 'Error');
  }
}
AbstractError.prototype.name = 'Abstract Error';

class OutOfCapacityError extends AbstractError {
}
OutOfCapacityError.prototype.name = 'Out Of Capacity Error';

export { OutOfCapacityError as OutOfCapacity };
