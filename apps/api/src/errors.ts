export class AppError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly errorCode: string,
    message: string,
  ) {
    super(message);
    this.name = "AppError";
  }
}

export function appError(statusCode: number, errorCode: string, message: string): never {
  throw new AppError(statusCode, errorCode, message);
}
