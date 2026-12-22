package hosted

import (
	"bytes"
	"encoding/json"
	"strconv"
	"unicode/utf8"
)

// Decode objects before converting them to structs. encoding/json otherwise
// folds field names, replaces lone surrogates and silently accepts duplicates.
func object(raw []byte) (map[string]json.RawMessage, bool) {
	if !utf8.Valid(raw) || !json.Valid(raw) || !paired(raw) {
		return nil, false
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	if t, _ := dec.Token(); t != json.Delim('{') {
		return nil, false
	}
	fields := map[string]json.RawMessage{}
	for dec.More() {
		t, _ := dec.Token()
		k, ok := t.(string)
		if !ok || fields[k] != nil {
			return nil, false
		}
		var v json.RawMessage
		if dec.Decode(&v) != nil {
			return nil, false
		}
		fields[k] = v
	}
	return fields, true
}

func paired(b []byte) bool {
	for i := 0; i < len(b); i++ {
		if b[i] != '\\' {
			continue
		}
		i++
		if b[i] != 'u' {
			continue
		}
		n, _ := strconv.ParseUint(string(b[i+1:i+5]), 16, 16)
		i += 4
		if n < 0xd800 || n > 0xdfff {
			continue
		}
		if n >= 0xdc00 || i+6 >= len(b) || b[i+1] != '\\' || b[i+2] != 'u' {
			return false
		}
		low, _ := strconv.ParseUint(string(b[i+3:i+7]), 16, 16)
		if low < 0xdc00 || low > 0xdfff {
			return false
		}
		i += 6
	}
	return true
}

func str(raw json.RawMessage) string {
	var s string
	if json.Unmarshal(raw, &s) != nil {
		return ""
	}
	return s
}

func scalar(raw json.RawMessage) (any, bool) {
	if len(raw) == 0 {
		return nil, false
	}
	switch raw[0] {
	case '"':
		return str(raw), true
	case 'n':
		return nil, true
	case 't', 'f':
		return raw[0] == 't', true
	default:
		n, err := strconv.ParseInt(string(raw), 10, 64)
		return n, err == nil && n >= -9007199254740991 && n <= 9007199254740991
	}
}

func descriptor(raw []byte) (Descriptor, bool) {
	d, ok := object(raw)
	if !ok || len(d) != 3 {
		return Descriptor{}, false
	}
	ref := Descriptor{str(d["provider"]), str(d["vault"]), str(d["ref"])}
	return ref, ref.Valid()
}

// Valid verifies the exact Kaa descriptor without trimming or choosing defaults.
func (ref Descriptor) Valid() bool {
	_, err := ParseReference(ref.Ref)
	return err == nil && ref.Provider == "kaa" && name.MatchString(ref.Vault)
}
