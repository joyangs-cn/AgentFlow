package main

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"math"
	"os"
	"path/filepath"
)

const (
	rtIcon      = 3
	rtGroupIcon = 14
	langENUS    = 0x0409

	imageFileMachineAMD64 = 0x8664
	imageScnCntInitData   = 0x00000040
	imageScnMemRead       = 0x40000000
	imageRelAMD64Addr32NB = 0x0003
	imageSymClassStatic   = 3
)

type iconFrame struct {
	size int
	png  []byte
}

func main() {
	root, err := findPluginRoot()
	if err != nil {
		fatal(err)
	}

	srcPath := filepath.Join(root, "assets", "app-icon-1024.png")
	f, err := os.Open(srcPath)
	if err != nil {
		fatal(fmt.Errorf("open %s: %w", srcPath, err))
	}
	srcImg, err := png.Decode(f)
	_ = f.Close()
	if err != nil {
		fatal(fmt.Errorf("decode %s: %w", srcPath, err))
	}

	sizes := []int{16, 32, 48, 256}
	frames := make([]iconFrame, 0, len(sizes))
	for _, sz := range sizes {
		resized := resizeBoxFilter(srcImg, sz, sz)
		var buf bytes.Buffer
		enc := png.Encoder{CompressionLevel: png.BestCompression}
		if err := enc.Encode(&buf, resized); err != nil {
			fatal(fmt.Errorf("encode %dx%d png: %w", sz, sz, err))
		}
		frames = append(frames, iconFrame{size: sz, png: buf.Bytes()})
	}

	icoPath := filepath.Join(root, "assets", "app-icon.ico")
	if err := os.WriteFile(icoPath, buildICO(frames), 0o644); err != nil {
		fatal(fmt.Errorf("write %s: %w", icoPath, err))
	}
	fmt.Printf("Generated %s (%d frames)\n", icoPath, len(frames))

	sysoPath := filepath.Join(root, "cmd", "agent-reporter-gui", "rsrc_windows_amd64.syso")
	if err := os.MkdirAll(filepath.Dir(sysoPath), 0o755); err != nil {
		fatal(err)
	}
	if err := os.WriteFile(sysoPath, buildWindowsAMD64Syso(frames), 0o644); err != nil {
		fatal(fmt.Errorf("write %s: %w", sysoPath, err))
	}
	fmt.Printf("Generated %s\n", sysoPath)
}

func findPluginRoot() (string, error) {
	wd, err := os.Getwd()
	if err != nil {
		return "", err
	}
	for dir := wd; ; dir = filepath.Dir(dir) {
		if _, err := os.Stat(filepath.Join(dir, "go.mod")); err == nil {
			return dir, nil
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			break
		}
	}
	return "", fmt.Errorf("could not locate go.mod from %s", wd)
}

func fatal(err error) {
	fmt.Fprintf(os.Stderr, "gen-win-icon: %v\n", err)
	os.Exit(1)
}

// resizeBoxFilter downsamples src into a crisp dstW x dstH NRGBA image using area averaging.
func resizeBoxFilter(src image.Image, dstW, dstH int) *image.NRGBA {
	sb := src.Bounds()
	srcW := sb.Dx()
	srcH := sb.Dy()
	dst := image.NewNRGBA(image.Rect(0, 0, dstW, dstH))
	if srcW == 0 || srcH == 0 {
		return dst
	}

	scaleX := float64(srcW) / float64(dstW)
	scaleY := float64(srcH) / float64(dstH)

	for dy := 0; dy < dstH; dy++ {
		sy0 := float64(dy) * scaleY
		sy1 := float64(dy+1) * scaleY
		iy0 := int(math.Floor(sy0))
		iy1 := int(math.Ceil(sy1)) - 1
		if iy1 < iy0 {
			iy1 = iy0
		}
		if iy1 >= srcH {
			iy1 = srcH - 1
		}

		for dx := 0; dx < dstW; dx++ {
			sx0 := float64(dx) * scaleX
			sx1 := float64(dx+1) * scaleX
			ix0 := int(math.Floor(sx0))
			ix1 := int(math.Ceil(sx1)) - 1
			if ix1 < ix0 {
				ix1 = ix0
			}
			if ix1 >= srcW {
				ix1 = srcW - 1
			}

			var sumR, sumG, sumB, sumA, totalW float64
			for sy := iy0; sy <= iy1; sy++ {
				wy := math.Min(float64(sy+1), sy1) - math.Max(float64(sy), sy0)
				if wy <= 0 {
					continue
				}
				for sx := ix0; sx <= ix1; sx++ {
					wx := math.Min(float64(sx+1), sx1) - math.Max(float64(sx), sx0)
					if wx <= 0 {
						continue
					}
					w := wx * wy
					c := color.NRGBAModel.Convert(src.At(sb.Min.X+sx, sb.Min.Y+sy)).(color.NRGBA)
					a := float64(c.A) / 255.0
					// Premultiply before averaging to prevent dark halo fringes.
					sumR += float64(c.R) * a * w
					sumG += float64(c.G) * a * w
					sumB += float64(c.B) * a * w
					sumA += float64(c.A) * w
					totalW += w
				}
			}
			if totalW <= 0 {
				continue
			}
			avgA := sumA / totalW
			if avgA <= 0.5 {
				dst.SetNRGBA(dx, dy, color.NRGBA{})
				continue
			}
			alphaFrac := avgA / 255.0
			r := clampByte((sumR / totalW) / alphaFrac)
			g := clampByte((sumG / totalW) / alphaFrac)
			b := clampByte((sumB / totalW) / alphaFrac)
			a := clampByte(avgA)
			dst.SetNRGBA(dx, dy, color.NRGBA{R: r, G: g, B: b, A: a})
		}
	}
	return dst
}

func clampByte(v float64) uint8 {
	if v <= 0 {
		return 0
	}
	if v >= 255 {
		return 255
	}
	return uint8(math.Round(v))
}

func icoDimByte(size int) uint8 {
	if size >= 256 {
		return 0
	}
	return uint8(size)
}

func buildICO(frames []iconFrame) []byte {
	var buf bytes.Buffer
	// ICONDIR
	_ = binary.Write(&buf, binary.LittleEndian, uint16(0)) // idReserved
	_ = binary.Write(&buf, binary.LittleEndian, uint16(1)) // idType (1 = icon)
	_ = binary.Write(&buf, binary.LittleEndian, uint16(len(frames)))

	offset := uint32(6 + len(frames)*16)
	for _, fr := range frames {
		dim := icoDimByte(fr.size)
		buf.WriteByte(dim)                                                 // bWidth
		buf.WriteByte(dim)                                                 // bHeight
		buf.WriteByte(0)                                                   // bColorCount
		buf.WriteByte(0)                                                   // bReserved
		_ = binary.Write(&buf, binary.LittleEndian, uint16(1))             // wPlanes
		_ = binary.Write(&buf, binary.LittleEndian, uint16(32))            // wBitCount
		_ = binary.Write(&buf, binary.LittleEndian, uint32(len(fr.png)))   // dwBytesInRes
		_ = binary.Write(&buf, binary.LittleEndian, offset)                // dwImageOffset
		offset += uint32(len(fr.png))
	}
	for _, fr := range frames {
		buf.Write(fr.png)
	}
	return buf.Bytes()
}

func buildGroupIconResource(frames []iconFrame) []byte {
	var buf bytes.Buffer
	// GRPICONDIR
	_ = binary.Write(&buf, binary.LittleEndian, uint16(0)) // idReserved
	_ = binary.Write(&buf, binary.LittleEndian, uint16(1)) // idType (1 = icon)
	_ = binary.Write(&buf, binary.LittleEndian, uint16(len(frames)))
	for idx, fr := range frames {
		dim := icoDimByte(fr.size)
		buf.WriteByte(dim)                                               // bWidth
		buf.WriteByte(dim)                                               // bHeight
		buf.WriteByte(0)                                                 // bColorCount
		buf.WriteByte(0)                                                 // bReserved
		_ = binary.Write(&buf, binary.LittleEndian, uint16(1))           // wPlanes
		_ = binary.Write(&buf, binary.LittleEndian, uint16(32))          // wBitCount
		_ = binary.Write(&buf, binary.LittleEndian, uint32(len(fr.png))) // dwBytesInRes
		_ = binary.Write(&buf, binary.LittleEndian, uint16(idx+1))       // nID (1-based RT_ICON ID)
	}
	return buf.Bytes()
}

func buildWindowsAMD64Syso(frames []iconFrame) []byte {
	grpBytes := buildGroupIconResource(frames)

	// Collect all resource leaves: RT_ICON (1..N) + RT_GROUP_ICON (1).
	nIcons := len(frames)
	totalLeaves := nIcons + 1

	// Layout inside .rsrc section:
	// 1. Root directory (type): 16 + 2*8 = 32 bytes (Type 3, Type 14)
	// 2. Type 3 (RT_ICON) name/ID directory: 16 + nIcons*8 bytes
	// 3. Type 14 (RT_GROUP_ICON) name/ID directory: 16 + 1*8 = 24 bytes
	// 4. Language directories: totalLeaves * (16 + 8) = totalLeaves * 24 bytes
	// 5. IMAGE_RESOURCE_DATA_ENTRY array: totalLeaves * 16 bytes
	// 6. Resource payloads (4-byte aligned each)
	rootDirOff := uint32(0)
	iconDirOff := rootDirOff + uint32(16+2*8)
	grpDirOff := iconDirOff + uint32(16+nIcons*8)
	langDirBase := grpDirOff + uint32(16+1*8)
	dataEntryBase := langDirBase + uint32(totalLeaves*24)
	payloadBase := dataEntryBase + uint32(totalLeaves*16)

	var rsrc bytes.Buffer
	writeDirHeader := func(numID uint16) {
		_ = binary.Write(&rsrc, binary.LittleEndian, uint32(0)) // Characteristics
		_ = binary.Write(&rsrc, binary.LittleEndian, uint32(0)) // TimeDateStamp
		_ = binary.Write(&rsrc, binary.LittleEndian, uint16(0)) // MajorVersion
		_ = binary.Write(&rsrc, binary.LittleEndian, uint16(0)) // MinorVersion
		_ = binary.Write(&rsrc, binary.LittleEndian, uint16(0)) // NumberOfNamedEntries
		_ = binary.Write(&rsrc, binary.LittleEndian, numID)     // NumberOfIdEntries
	}
	writeDirEntry := func(id uint32, offset uint32, isSubdir bool) {
		_ = binary.Write(&rsrc, binary.LittleEndian, id)
		if isSubdir {
			offset |= 0x80000000
		}
		_ = binary.Write(&rsrc, binary.LittleEndian, offset)
	}

	// 1. Root directory (sorted: 3, 14)
	writeDirHeader(2)
	writeDirEntry(rtIcon, iconDirOff, true)
	writeDirEntry(rtGroupIcon, grpDirOff, true)

	// 2. RT_ICON ID directory (1..nIcons)
	writeDirHeader(uint16(nIcons))
	for i := 0; i < nIcons; i++ {
		writeDirEntry(uint32(i+1), langDirBase+uint32(i*24), true)
	}

	// 3. RT_GROUP_ICON ID directory (ID 1)
	writeDirHeader(1)
	writeDirEntry(1, langDirBase+uint32(nIcons*24), true)

	// 4. Language directories (each points to its IMAGE_RESOURCE_DATA_ENTRY)
	for i := 0; i < totalLeaves; i++ {
		writeDirHeader(1)
		writeDirEntry(langENUS, dataEntryBase+uint32(i*16), false)
	}

	// 5. Data entries + compute payload offsets + COFF relocations
	type reloc struct {
		virtualAddr uint32
	}
	relocs := make([]reloc, 0, totalLeaves)
	var payloads bytes.Buffer
	curPayloadOff := payloadBase

	addLeaf := func(data []byte, entryIdx int) {
		entryOff := dataEntryBase + uint32(entryIdx*16)
		relocs = append(relocs, reloc{virtualAddr: entryOff})
		_ = binary.Write(&rsrc, binary.LittleEndian, curPayloadOff)     // OffsetToData (relocated via ADDR32NB)
		_ = binary.Write(&rsrc, binary.LittleEndian, uint32(len(data))) // Size
		_ = binary.Write(&rsrc, binary.LittleEndian, uint32(0))         // CodePage
		_ = binary.Write(&rsrc, binary.LittleEndian, uint32(0))         // Reserved

		payloads.Write(data)
		for payloads.Len()%4 != 0 {
			payloads.WriteByte(0)
		}
		curPayloadOff = payloadBase + uint32(payloads.Len())
	}

	for i, fr := range frames {
		addLeaf(fr.png, i)
	}
	addLeaf(grpBytes, nIcons)

	// 6. Append payloads
	rsrc.Write(payloads.Bytes())
	for rsrc.Len()%4 != 0 {
		rsrc.WriteByte(0)
	}

	rsrcBytes := rsrc.Bytes()
	rawDataPtr := uint32(20 + 40) // IMAGE_FILE_HEADER + 1 IMAGE_SECTION_HEADER
	relocPtr := rawDataPtr + uint32(len(rsrcBytes))
	symTablePtr := relocPtr + uint32(len(relocs)*10)

	var coff bytes.Buffer
	// IMAGE_FILE_HEADER (20 bytes)
	_ = binary.Write(&coff, binary.LittleEndian, uint16(imageFileMachineAMD64))
	_ = binary.Write(&coff, binary.LittleEndian, uint16(1))           // NumberOfSections
	_ = binary.Write(&coff, binary.LittleEndian, uint32(0))           // TimeDateStamp
	_ = binary.Write(&coff, binary.LittleEndian, symTablePtr)         // PointerToSymbolTable
	_ = binary.Write(&coff, binary.LittleEndian, uint32(1))           // NumberOfSymbols
	_ = binary.Write(&coff, binary.LittleEndian, uint16(0))           // SizeOfOptionalHeader
	_ = binary.Write(&coff, binary.LittleEndian, uint16(0x0004))      // Characteristics (IMAGE_FILE_LINE_NUMS_STRIPPED)

	// IMAGE_SECTION_HEADER ".rsrc" (40 bytes)
	var secName [8]byte
	copy(secName[:], ".rsrc")
	coff.Write(secName[:])
	_ = binary.Write(&coff, binary.LittleEndian, uint32(0))              // VirtualSize (0 in COFF object)
	_ = binary.Write(&coff, binary.LittleEndian, uint32(0))              // VirtualAddress
	_ = binary.Write(&coff, binary.LittleEndian, uint32(len(rsrcBytes))) // SizeOfRawData
	_ = binary.Write(&coff, binary.LittleEndian, rawDataPtr)             // PointerToRawData
	_ = binary.Write(&coff, binary.LittleEndian, relocPtr)               // PointerToRelocations
	_ = binary.Write(&coff, binary.LittleEndian, uint32(0))              // PointerToLinenumbers
	_ = binary.Write(&coff, binary.LittleEndian, uint16(len(relocs)))    // NumberOfRelocations
	_ = binary.Write(&coff, binary.LittleEndian, uint16(0))              // NumberOfLinenumbers
	_ = binary.Write(&coff, binary.LittleEndian, uint32(imageScnCntInitData|imageScnMemRead))

	// Section raw data
	coff.Write(rsrcBytes)

	// Relocations (10 bytes each)
	for _, r := range relocs {
		_ = binary.Write(&coff, binary.LittleEndian, r.virtualAddr)
		_ = binary.Write(&coff, binary.LittleEndian, uint32(0)) // SymbolTableIndex = 0 (.rsrc)
		_ = binary.Write(&coff, binary.LittleEndian, uint16(imageRelAMD64Addr32NB))
	}

	// Symbol table: 1 entry (18 bytes) for ".rsrc"
	coff.Write(secName[:])
	_ = binary.Write(&coff, binary.LittleEndian, uint32(0)) // Value
	_ = binary.Write(&coff, binary.LittleEndian, int16(1))  // SectionNumber (1-based)
	_ = binary.Write(&coff, binary.LittleEndian, uint16(0)) // Type
	coff.WriteByte(imageSymClassStatic)                     // StorageClass
	coff.WriteByte(0)                                       // NumberOfAuxSymbols

	// String table (4 bytes: size=4, empty)
	_ = binary.Write(&coff, binary.LittleEndian, uint32(4))

	return coff.Bytes()
}
