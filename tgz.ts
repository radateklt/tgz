/**
 * TgzArchive
 * @version 0.1.0
 * @package @radatek/tgz
 * @copyright Darius Kisonas 2025
 * @license MIT
 */

import fs from 'fs'
import path from 'path'
import zlib from 'zlib'
import { Readable, Writable, Transform } from 'stream'
import { pipeline } from 'stream/promises';
import { buffer } from 'node:stream/consumers'

export class TgzArchive {
  private archivePath: string
  private outputStream: Writable
  private gzip: zlib.Gzip
  private finalized = false
  private padding = Buffer.alloc(512)

  constructor(archivePath: string | Writable) {
    this.archivePath = typeof archivePath === 'string' ? archivePath : ''
    if (typeof archivePath !== 'string')
      this.outputStream = archivePath
    else
      this.outputStream = fs.createWriteStream(this.archivePath)
    this.gzip = zlib.createGzip({ level: 6 })
    this.gzip.pipe(this.outputStream)
  }

  private async _writeGzip(data: Buffer): Promise<void> {
    return new Promise<void>((resolve, reject) =>
      this.gzip.write(data, (error) => error ? reject(error): resolve()))
  }

  /**
   * Add a file or directory to the archive
   */
  async add(fileOrDir: string, archivePath?: string): Promise<void> {
    if (this.finalized)
      throw new Error('Archive already finalized')

    const targetPath = archivePath || path.basename(fileOrDir)
    const stats = await fs.promises.stat(fileOrDir)

    if (stats.isDirectory())
      await this._addDirectory(fileOrDir, targetPath, stats)
    else
      await this._addFile(fileOrDir, targetPath, stats)
  }

  private async _addDirectory(dirPath: string, archivePath: string, stats: fs.Stats): Promise<void> {
    // Add directory header
    if (archivePath && archivePath !== '.' && archivePath !== '..') {
      const header = this._tarHeader(archivePath + '/', '5', 0, stats.mode, stats.mtime)
      await this._writeGzip(header)
    }

    // Recursively add directory contents
    const entries = await fs.promises.readdir(dirPath)
    for (const entry of entries) {
      const fullPath = path.join(dirPath, entry)
      const entryArchivePath = path.join(archivePath, entry)
      await this.add(fullPath, entryArchivePath)
    }
  }

  private async _addFile(filePath: string, archivePath: string, stats: fs.Stats): Promise<void> {
    if (stats.isSymbolicLink()) {
      const header = this._tarHeader(archivePath, '2', 0, stats.mode, stats.mtime, await fs.promises.readlink(filePath))
      await this._writeGzip(header)  
      return
    }

    const header = this._tarHeader(archivePath, '0', stats.size, stats.mode, stats.mtime)      
    await this._writeGzip(header)
    
    // Stream file content with proper backpressure
    const readStream = fs.createReadStream(filePath)
    
    for await (const chunk of readStream)
      await this._writeGzip(chunk)
    // Add padding
    const padding = 512 - (stats.size % 512)
    if (padding < 512)
      await this._writeGzip(this.padding.subarray(0, padding))
  }

  /**
   * Add content directly to archive
   */
  async addContent(name: string, content: Buffer | string, mode = 0o644): Promise<void> {
    if (this.finalized)
      throw new Error('Archive already finalized')

    const contentBuffer = Buffer.isBuffer(content) ? content : Buffer.from(content)
    const header = this._tarHeader(name, '0', contentBuffer.length, mode | 0o644)

    await this._writeGzip(header)
    await this._writeGzip(contentBuffer)
    
    const padding = 512 - (contentBuffer.length % 512)
    if (padding < 512)
      await this._writeGzip(this.padding.subarray(0, padding))
  }

  /**
   * Add content directly to archive
   */
  async addSymlink(name: string, nameLink: string): Promise<void> {
    if (this.finalized)
      throw new Error('Archive already finalized')

    const header = this._tarHeader(name, '2', 0, 0, undefined, nameLink)
    await this._writeGzip(header)
  }

  /**
   * Finalize and write the archive
   */
  async finish(): Promise<void> {
    if (this.finalized)
      throw new Error('Archive already finalized')

    // Write two empty blocks for tar EOF
    await this._writeGzip(this.padding)
    await this._writeGzip(this.padding)
    this.gzip.end()

    // Wait for stream to finish
    await new Promise<void>((resolve, reject) => {
      this.outputStream.on('finish', resolve)
      this.outputStream.on('error', reject)
    })
    this.finalized = true
  }

  /**
   * Extract archive to destination
   */
  static async extract(archivePath: string | Readable, destination: string): Promise<void> {
    // Create destination directory
    await fs.promises.mkdir(destination, { recursive: true })
      
    let header: any = null
    let bytesRemaining = 0
    let currentFile: fs.WriteStream | null = null
    let buffer = Buffer.alloc(0)

    const processChunk = async (chunk: Buffer): Promise<void> => {
      // Use Buffer.concat instead of deprecated buffer.slice
      buffer = Buffer.concat([buffer, chunk])
      
      while (buffer.length >= 512) {
        const maxBufferLength = buffer.length - buffer.length % 512

        if (!header) {
          // Read header
          header = TgzArchive._parseTarHeader(buffer.subarray(0, 512))
          buffer = buffer.subarray(512)
          if (header.name === '')
            break
          bytesRemaining = header.size
          
          switch (header.typeflag) {
            case '0':
            case '\0': {
              // Regular file
              const filePath = path.join(destination, header.name)
              await fs.promises.mkdir(path.dirname(filePath), { recursive: true }).catch(() => {})
              currentFile = fs.createWriteStream(filePath)
              
              if (header.mode) {
                const fName = filePath, fMode = header.mode 
                currentFile.on('close', () => fs.promises.chmod(fName, fMode).catch(() => {}))
              }
              continue
            }
            case '2': {
              // Symbolic link
              const filePath = path.join(destination, header.name)
              const linkPath = header.linkname.startsWith('/') ? header.linkname : path.join(destination, header.linkname)
              await fs.promises.mkdir(path.dirname(filePath), { recursive: true }).catch(() => {})
              await fs.promises.symlink(linkPath, filePath).catch(() => {})
              break
            }
            case '5': {
              // Directory
              const dirPath = path.join(destination, header.name)
              await fs.promises.mkdir(dirPath, { recursive: true }).catch(() => {})
              if (header.mode)
                await fs.promises.chmod(dirPath, header.mode).catch(() => {})
              break
            }
          }
          header = null
          bytesRemaining = 0
        } else if (bytesRemaining > 0) {
          // Read file content
          const toRead = Math.min(bytesRemaining, maxBufferLength)
          const contentChunk = buffer.subarray(0, toRead)
          bytesRemaining -= toRead
          if (toRead < maxBufferLength) {
            const padding = (toRead + 511) >> 9 << 9
            buffer = buffer.subarray(padding)
          } else
            buffer = buffer.subarray(toRead)

          if (currentFile && contentChunk.length > 0) {
            // Use callback-based write for backpressure
            await new Promise<void>((resolve, reject) => {
              currentFile!.write(contentChunk, (error) => error ? reject(error) : resolve())
            })
          }
          
          if (bytesRemaining === 0) {
            // File complete
            if (currentFile) {
              await new Promise<void>((resolve) => currentFile!.end(resolve))
              currentFile = null
            }
            header = null
          }
        }
      }
    }

    await pipeline(
      typeof archivePath === 'string' ? fs.createReadStream(archivePath) : archivePath,
      zlib.createGunzip(),
      async function* (source) {
        for await (const chunk of source) {
          await processChunk(chunk)
          yield chunk
        }
      }
    )
  }

  private _tarHeader(
    name: string,
    typeflag: string,
    size: number,
    mode = 0o644,
    mtime?: Date,
    linkname?: string
  ): Buffer {
    const header = Buffer.alloc(512)
    let offset = 0
    const write = (value: string, length: number): void => {
      header.write(value, offset, length, 'utf8')
      offset += length
    }
    
    // File name (100 bytes)
    write(name.slice(0, 100), 100)
    // File mode (8 bytes)
    write((mode & 0o777).toString(8).padStart(7, '0') + ' ', 8)
    // Owner ID (8 bytes)
    write('0'.padStart(7, '0') + ' ', 8)
    // Group ID (8 bytes)
    write('0'.padStart(7, '0') + ' ', 8)
    // File size (12 bytes)
    write(size.toString(8).padStart(11, '0') + ' ', 12)
    // Modification time (12 bytes)
    const mtimeValue = mtime ? Math.floor(mtime.getTime() / 1000) : Math.floor(Date.now() / 1000)
    write(mtimeValue.toString(8).padStart(11, '0') + ' ', 12)
    // Checksum placeholder (8 bytes)
    write('        ', 8)
    // Type flag (1 byte)
    write(typeflag, 1)
    // Link name (100 bytes)
    write((linkname || '').slice(0, 100), 100)
    // Magic (6 bytes)
    write('ustar ', 6)
    // Version (2 bytes)
    write(' ', 2)
    // Calculate and write checksum
    const checksum = this._tarChecksum(header)
    header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 8)    
    return header
  }

  private _tarChecksum(header: Buffer): number {
    let sum = 8 * 32    
    for (let i = 0; i < 512; i++) {
      if (i >= 148 && i < 156) continue
      sum += header[i]
    }
    return sum
  }

  private static _parseTarHeader(headerBuffer: Buffer): {
    name: string
    mode: number
    size: number
    typeflag: string
    mtime: number
    linkname?: string
  } {
    if (headerBuffer.every(byte => byte === 0))
      return { name: '', mode: 0, size: 0, typeflag: '', mtime: 0 }
    
    const name = TgzArchive._readNullTerminated(headerBuffer, 0, 100)
    const mode = parseInt(TgzArchive._readNullTerminated(headerBuffer, 100, 8), 8) || 0
    const size = parseInt(TgzArchive._readNullTerminated(headerBuffer, 124, 12), 8) || 0
    const typeflag = String.fromCharCode(headerBuffer[156])
    const mtime = parseInt(TgzArchive._readNullTerminated(headerBuffer, 136, 12), 8) || 0
    const linkname = TgzArchive._readNullTerminated(headerBuffer, 157, 100)
    return { name, mode, size, typeflag, mtime, linkname }
  }

  private static _readNullTerminated(buffer: Buffer, offset: number, length: number): string {
    let end = offset
    while (end < offset + length && buffer[end] !== 0)
      end++
    return buffer.toString('utf8', offset, end).trim()
  }

  /**
   * List contents of archive
   */
  static async list(archivePath: string): Promise<string[]> {
    return new Promise<string[]>((resolve, reject) => {
      const files: string[] = []
      const stream = this._createReadStream(archivePath, (header: any) => {
        if (!header) {
          stream.destroy()
          return true
        }
        files.push(header.name)
        return false
      })
      stream.on('close', () => {
        resolve(files)
      })
      stream.on('error', reject)
    })
  }

  /**
   * Extract specific file from archive
   */
  static async extractFile(archivePath: string, filePath: string): Promise<Buffer> {
    return await buffer(this._createReadStream(archivePath, header => header.name === filePath))
  }

  /**
   * Read a specific file from archive as a stream
   */
  static extractStream(archivePath: string, filePath: string): Readable {
    return this._createReadStream(archivePath, header => header.name === filePath)
  }

  private static _createReadStream(archivePath: string, filter: (header: any) => boolean): Readable {
    const gunzip = zlib.createGunzip()
    const readStream = fs.createReadStream(archivePath)
    
    let found = false
    let extracting = false
    let bytesRemaining = 0
    let buffer = Buffer.alloc(0)
    let skipBytes = 0
    
    const outputStream = new Transform({
      transform(chunk, encoding, callback) {
        if (skipBytes) {
          if (skipBytes >= chunk.length) {
            skipBytes -= chunk.length
            callback()
            return
          }
          chunk = chunk.subarray(skipBytes)
          skipBytes = 0
        }
        buffer = Buffer.concat([buffer, chunk])
        while (buffer.length >= 512) {
          if (extracting) {
            const toRead = Math.min(bytesRemaining, buffer.length)
            this.push(buffer.subarray(0, toRead))
            bytesRemaining -= toRead
            
            if (bytesRemaining === 0) {
              extracting = false
              this.push(null)
              readStream.destroy()
              gunzip.destroy()
            }
            break
          }
          if (found)
            break
          const header = TgzArchive._parseTarHeader(buffer.subarray(0, 512))
          buffer = buffer.subarray(512)
          if (header.name === '') {
            this.push(null)
            readStream.destroy()
            gunzip.destroy()
            if (!filter(null))
              return callback(new Error('File not found'))
            break
          }
          if (filter(header)) {
            found = true
            extracting = true
            bytesRemaining = header.size
          } else {
            skipBytes = (header.size + 511) >> 9 << 9
            if (skipBytes <= buffer.length) {
              buffer = buffer.subarray(skipBytes)
              skipBytes = 0
            } else {
              skipBytes -= buffer.length
              buffer = Buffer.alloc(0)
            }
          }
        }
        callback()
      },
      flush(callback) {
        callback()
      }
    })
    
    readStream.pipe(gunzip).pipe(outputStream)    
    return outputStream
  }
}

/** @example

// Create archive
const archive = new TgzArchive('archive.tar.gz')
// Add files
await archive.add('path/to/dir', 'tar/dir')
await archive.add('path/to/file.txt', '.')
await archive.addContent('my/file.txt', 'File content')
// Finalize
await archive.finish()

// Extract to directory
await TgzArchive.extract('archive.tar.gz', './extracted')
  
// Extract file as buffer
const packageInfo = JSON.parse((await TgzArchive.extractFile('archive.tar.gz', 'package.json')).toString)

// Extract file as stream
const stream = TgzArchive.extractStream('archive.tar.gz', 'large-file.bin')
stream.pipe(fs.createWriteStream('extracted-large-file.bin'))

// Files list
const list = await TgzArchive.list('archive.tar.gz')
*/
